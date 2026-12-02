import type {
  Evaluate, ExpressionContext,
} from '../../expression/expression.ts';
import {
  batchesFor, filterBatch, flattenBatches, mapBatch, transformBatches,
} from '../../query-plan/plan.ts';
import type { Relation } from '../../query-plan/plan.ts';
import { truth } from '../../values/values.ts';
import type { SqlRow } from '../../values/values.ts';
import type { Expr, ExprCall } from '../../parser/ast.ts';
import { measureBatches, measureRows } from '../../runtime/profile.ts';
import {
  emptyLimitRows, filteredBatches, filteredRows, paginate,
} from './select-stream.ts';
import type { SqlRows } from './select-stream.ts';
import type { PreparedSelect, SelectStages } from './select-planner.ts';
import { projectResult } from './select-sort.ts';
import { aggregateExecutor } from './select-aggregate.ts';
import {
  hasSubqueryExpression,
  prepareAggregateCallSubqueries,
  prepareSubqueriesInExpressions,
  prepareWhereSubqueries,
} from '../subquery/subquery-evaluate.ts';
import { requireValue } from '../../shared/require-value.ts';

async function* prepareWhereRows(
  input: SqlRows,
  expressions: readonly Expr[],
  context: ExpressionContext,
): AsyncGenerator<SqlRow, void, unknown> {
  for await (const row of input) {
    await prepareWhereSubqueries(expressions, row, context);
    yield row;
  }
}

async function* prepareAggregateRows(
  input: SqlRows,
  keys: readonly Expr[],
  calls: readonly ExprCall[],
  context: ExpressionContext,
): AsyncGenerator<SqlRow, void, unknown> {
  for await (const row of input) {
    await prepareSubqueriesInExpressions(keys, row, context);
    for (const call of calls) {
      await prepareAggregateCallSubqueries(call, row, context);
    }
    yield row;
  }
}

async function* prepareWindowRows(
  input: SqlRows,
  windows: PreparedSelect['windowInputs'],
  context: ExpressionContext,
): AsyncGenerator<SqlRow, void, unknown> {
  for await (const row of input) {
    for (const { call, expressions } of windows) {
      await prepareSubqueriesInExpressions(expressions, row, context);
      if (call.function.name === 'lead' || call.function.name === 'lag') {
        await prepareSubqueriesInExpressions(
          call.args.slice(0, 2), row, context,
        );
      } else {
        await prepareAggregateCallSubqueries(call, row, context);
      }
    }
    yield row;
  }
}

async function* prepareProjectionRows(
  input: SqlRows,
  expressions: readonly Expr[],
  context: ExpressionContext,
): AsyncGenerator<SqlRow, void, unknown> {
  for await (const row of input) {
    await prepareSubqueriesInExpressions(expressions, row, context);
    yield row;
  }
}

function filteredInputBatches(
  selection: PreparedSelect,
  source: Relation,
  predicate: Evaluate | undefined,
  filterStep: SelectStages['filterStep'],
  signal?: AbortSignal,
  coalesce = true,
) {
  const input = requireValue(
    batchesFor(source, signal),
    'Missing projection batches',
  );
  const preparedWhere = transformBatches(
    input,
    (batch) => (async function* () {
      for await (const row of batch) {
        signal?.throwIfAborted();
        await prepareWhereSubqueries(
          selection.residual,
          row,
          selection.context,
        );
        yield row;
      }
    })(),
    signal,
    coalesce,
  );
  const filtered = predicate
    ? transformBatches(
      preparedWhere,
      (batch) => filterBatch(
        batch,
        (row) => truth(predicate(row)) === true,
        signal,
      ),
      signal,
      coalesce,
    )
    : preparedWhere;
  const measured = filterStep
    ? measureBatches(filterStep, filtered, signal)
    : filtered;
  return measured;
}

function preparedInputBatches(
  selection: PreparedSelect,
  source: Relation,
  predicate: Evaluate | undefined,
  filterStep: SelectStages['filterStep'],
  signal?: AbortSignal,
  coalesce = true,
) {
  const measured = filteredInputBatches(
    selection, source, predicate, filterStep, signal, coalesce,
  );
  const expressions = [
    ...selection.items.map(({ expr }) => expr),
    ...selection.orderItems.map(({ by }) => by),
  ];
  return transformBatches(
    measured,
    (batch) => (async function* () {
      for await (const row of batch) {
        signal?.throwIfAborted();
        await prepareSubqueriesInExpressions(
          expressions,
          row,
          selection.resultContext,
        );
        yield row;
      }
    })(),
    signal,
    coalesce,
  );
}

function preparedAggregateBatches(
  selection: PreparedSelect,
  source: Relation,
  predicate: Evaluate | undefined,
  filterStep: SelectStages['filterStep'],
  signal?: AbortSignal,
) {
  const filtered = filteredInputBatches(
    selection, source, predicate, filterStep, signal,
  );
  return transformBatches(
    filtered,
    (batch) => (async function* () {
      for await (const row of batch) {
        signal?.throwIfAborted();
        await prepareSubqueriesInExpressions(
          selection.grouping.keys,
          row,
          selection.context,
        );
        for (const call of selection.calls) {
          await prepareAggregateCallSubqueries(
            call,
            row,
            selection.context,
          );
        }
        yield row;
      }
    })(),
    signal,
  );
}

function preparedWindowBatches(
  selection: PreparedSelect,
  source: Relation,
  predicate: Evaluate | undefined,
  filterStep: SelectStages['filterStep'],
  signal?: AbortSignal,
) {
  const filtered = filteredInputBatches(
    selection, source, predicate, filterStep, signal,
  );
  return transformBatches(
    filtered,
    (batch) => (async function* () {
      for await (const row of batch) {
        signal?.throwIfAborted();
        for (const { call, expressions } of selection.windowInputs) {
          await prepareSubqueriesInExpressions(
            expressions,
            row,
            selection.aggregateContext,
          );
          if (call.function.name === 'lead' || call.function.name === 'lag') {
            await prepareSubqueriesInExpressions(
              call.args.slice(0, 2),
              row,
              selection.aggregateContext,
            );
          } else {
            await prepareAggregateCallSubqueries(
              call,
              row,
              selection.aggregateContext,
            );
          }
        }
        yield row;
      }
    })(),
    signal,
  );
}

function directBatches(
  selection: PreparedSelect,
  source: Relation,
  stages: SelectStages,
  project: (row: SqlRow) => SqlRow,
  predicate?: Evaluate,
  hasSubqueries = false,
) {
  const { aggregateStep, windowStep, distinctStep, sortStep, limitStep } =
    stages;
  const batches = source.batches;
  if (
    !batches ||
    aggregateStep ||
    windowStep ||
    distinctStep ||
    sortStep
  ) {
    return;
  }
  const { filterStep, projectStep } = stages;
  return (signal?: AbortSignal) => {
    const coalesce = !limitStep;
    const input = hasSubqueries
      ? preparedInputBatches(
        selection, source, predicate, filterStep, signal, coalesce,
      )
      : requireValue(
        filteredBatches(
          source, predicate, true, signal, filterStep, coalesce,
        ),
        'Missing projection batches',
      );
    const projected = transformBatches(
      input,
      (batch) => mapBatch(batch, project, signal),
      signal,
      coalesce,
    );
    const measured = measureBatches(projectStep, projected, signal);
    if (!limitStep) {
      return measured;
    }
    const limited = (async function* () {
      yield paginate(
        flattenBatches(measured, signal),
        selection.offset,
        selection.limit,
      );
    })();
    return measureBatches(limitStep, limited, signal);
  };
}

function prepareSelectInputRows(
  selection: PreparedSelect,
  stages: SelectStages,
  sourceRows: SqlRows,
  signal: AbortSignal | undefined,
  hasSubqueries: boolean,
  maximumRank?: number,
): SqlRows {
  const { predicate, aggregation, having, windows } = selection;
  const { filterStep, aggregateStep, havingStep, windowStep } = stages;
  const whereNeedsPreparation = selection.residual.some((expression) =>
    hasSubqueryExpression(expression, selection.context),
  );
  const preparedSource = whereNeedsPreparation
    ? prepareWhereRows(sourceRows, selection.residual, selection.context)
    : sourceRows;
  let input = filteredRows(preparedSource, predicate, filterStep, signal);
  const aggregate = aggregateExecutor(selection, stages);
  if (aggregation && aggregate) {
    const aggregateNeedsPreparation =
      selection.grouping.keys.some((expression) =>
        hasSubqueryExpression(expression, selection.context),
      ) || selection.calls.some((call) =>
        hasSubqueryExpression(call, selection.context),
      );
    if (aggregateNeedsPreparation) {
      input = prepareAggregateRows(
        input,
        selection.grouping.keys,
        selection.calls,
        selection.context,
      );
    }
    const aggregateBatches = hasSubqueries &&
        !selection.grouping.sets && selection.source.batches
      ? preparedAggregateBatches(
        selection,
        selection.source,
        predicate,
        filterStep,
        signal,
      )
      : undefined;
    input = aggregate(input, signal, aggregateBatches);
  }
  if (havingStep && having) {
    const expression = selection.statement.having;
    if (expression &&
      hasSubqueryExpression(expression, selection.aggregateContext)) {
      input = prepareWhereRows(input, [expression], selection.aggregateContext);
    }
    input = filteredRows(input, having, havingStep, signal);
  }
  if (windowStep && windows) {
    const needsPreparation = selection.windowInputs.some(
      ({ call, expressions }) =>
        expressions.some((expression) =>
          hasSubqueryExpression(expression, selection.aggregateContext),
        ) || hasSubqueryExpression(call, selection.aggregateContext),
    );
    if (needsPreparation) {
      input = prepareWindowRows(
        input, selection.windowInputs, selection.aggregateContext,
      );
    }
    let batches: ReturnType<typeof filteredBatches>;
    if (hasSubqueries) {
      if (!aggregateStep && !havingStep && selection.source.batches) {
        batches = preparedWindowBatches(
          selection,
          selection.source,
          predicate,
          filterStep,
          signal,
        );
      }
    } else {
      batches = filteredBatches(
        selection.source,
        predicate,
        !aggregateStep,
        signal,
        filterStep,
      );
    }
    const ranked = maximumRank && windows.bounded
      ? windows.bounded(maximumRank, input, signal, batches)
      : windows.execute(input, signal, batches);
    input = measureRows(windowStep, ranked, signal);
  }
  return input;
}

export function selectRuntime(
  selection: PreparedSelect,
  stages: SelectStages,
  estimatedRows: number | undefined,
  includeEmptyAggregate: boolean,
): Relation {
  const {
    source,
    columns,
    projections,
    predicate,
    aggregation,
    grouping,
    windows,
    distinct,
    items,
    windowOperations,
    maximumInputRank,
    limit,
    offset,
  } = selection;
  const {
    plan,
    aggregateStep,
    windowStep,
    sortStep,
    limitStep,
    filterStep,
  } = stages;
  const project = (row: SqlRow) =>
    projections.map(({ evaluate }) => evaluate(row));
  const hasSubqueries = selection.subqueries.size > 0;
  const projectBatches = directBatches(
    selection, source, stages, project, predicate, hasSubqueries,
  );
  const canSortBatches =
    sortStep && !aggregateStep && !windowStep &&
    !distinct && !(maximumInputRank && source.rowNumber) && source.batches;
  function rows(signal?: AbortSignal, maximumRank?: number): SqlRows {
    if (!limit) {
      return emptyLimitRows(limitStep, signal);
    }
    if (projectBatches) {
      return flattenBatches(projectBatches(signal), signal);
    }
    const sourceRows =
      maximumInputRank && source.rowNumber
        ? source.rowNumber.rows(maximumInputRank, signal)
        : source.rows(signal);
    let input = prepareSelectInputRows(
      selection, stages, sourceRows, signal, hasSubqueries, maximumRank,
    );
    const projectionExpressions = [
      ...selection.items.map(({ expr }) => expr),
      ...selection.orderItems.map(({ by }) => by),
    ];
    if (
      projectionExpressions.some((expression) =>
        hasSubqueryExpression(expression, selection.resultContext),
      )
    ) {
      input = prepareProjectionRows(
        input, projectionExpressions, selection.resultContext,
      );
    }
    const sortBatches = canSortBatches
      ? () => {
        if (hasSubqueries) {
          return preparedInputBatches(
            selection, source, predicate, filterStep, signal,
          );
        }
        return filteredBatches(source, predicate, true, signal, filterStep);
      }
      : undefined;
    const result = projectResult(
      input, project, selection, stages, signal, sortBatches,
    );
    return limitStep
      ? measureRows(limitStep, paginate(result, offset, limit), signal)
      : result;
  }
  const rankSlot =
    windows?.bounded &&
    !aggregation &&
    !sortStep &&
    !limitStep &&
    !distinct &&
    items.every(
      ({ expr }) => expr.type === 'ref' || expr === windowOperations[0],
    )
      ? items.findIndex(({ expr }) => expr === windowOperations[0])
      : -1;
  return {
    columns,
    estimatedRows,
    plan,
    ...(projectBatches && { batches: projectBatches }),
    ...(includeEmptyAggregate &&
      aggregation &&
      !grouping.sets && {
        emptyAggregate() {
          return project(aggregation.emptyRow());
        },
      }),
    rows: (signal) => rows(signal),
    ...(rankSlot >= 0 && {
      rowNumber: {
        slot: rankSlot,
        rows: (maximum, signal) => rows(signal, maximum),
      },
    }),
  };
}
