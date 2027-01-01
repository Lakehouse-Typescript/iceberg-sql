import type { Evaluate } from '../../expression/expression.ts';
import {
  batchesFor, filterBatch, flattenBatches, mapBatch, transformBatches,
} from '../../query-plan/plan.ts';
import type { Relation } from '../../query-plan/plan.ts';
import { truth } from '../../values/values.ts';
import type { SqlRow } from '../../values/values.ts';
import { measureBatches, measureRows } from '../../runtime/profile.ts';
import {
  emptyLimitRows, filteredBatches, filteredRows, paginate,
} from './select-stream.ts';
import type { SqlRows } from './select-stream.ts';
import type { PreparedSelect, SelectStages } from './select-planner.ts';
import { projectResult } from './select-sort.ts';
import { aggregateExecutor } from './select-aggregate.ts';
import { hasSubqueryExpression } from '../subquery/subquery-evaluate.ts';
import {
  aggregateSpillLimit, automaticAggregateSpill, workingMemory,
} from '../../runtime/working-memory.ts';
import { requireValue } from '../../shared/require-value.ts';
import { puffinDistinctAggregateRow } from './select-runtime-distinct.ts';
import {
  prepareAggregateRows,
  prepareProjectionRows,
  prepareWhereRows,
  prepareWindowRows,
} from './select-runtime-prepare.ts';

function projectionExpressions(selection: PreparedSelect) {
  return [
    ...selection.items.map(({ expr }) => expr),
    ...selection.orderItems.map(({ by }) => by),
  ];
}

function prepareFilter(selection: PreparedSelect): boolean {
  return selection.residual.some(term =>
    !selection.subqueries.get(term)?.inlineLookup &&
    hasSubqueryExpression(term, selection.context));
}

function filteredInputBatches(
  selection: PreparedSelect,
  source: Relation,
  predicate: Evaluate | undefined,
  filterStep: SelectStages['filterStep'],
  signal?: AbortSignal,
  coalesce = true,
) {
  if (!prepareFilter(selection)) {
    return requireValue(
      filteredBatches(source, predicate, true, signal, filterStep, coalesce),
      'Missing projection batches',
    );
  }
  const input = requireValue(
    batchesFor(source, signal),
    'Missing projection batches',
  );
  const preparedWhere = transformBatches(
    input,
    (batch) => prepareWhereRows(
      batch, selection.residual, selection.context, signal,
    ),
    signal,
    coalesce,
    workingMemory(signal),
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
      workingMemory(signal),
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
  const expressions = projectionExpressions(selection);
  return transformBatches(
    measured,
    (batch) => prepareProjectionRows(
      batch,
      expressions,
      selection.resultContext,
      signal,
    ),
    signal,
    coalesce,
    workingMemory(signal),
  );
}

function preparedAggregateBatches(
  selection: PreparedSelect,
  source: Relation,
  predicate: Evaluate | undefined,
  filterStep: SelectStages['filterStep'],
  prepare: boolean,
  signal?: AbortSignal,
) {
  const filtered = filteredInputBatches(
    selection, source, predicate, filterStep, signal,
  );
  if (!prepare) {
    return filtered;
  }
  return transformBatches(
    filtered,
    (batch) => prepareAggregateRows(
      batch,
      selection.grouping.keys,
      selection.calls,
      selection.context,
      signal,
    ),
    signal,
    true,
    workingMemory(signal),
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
    (batch) => prepareWindowRows(
      batch, selection.windowInputs, selection.aggregateContext, signal,
    ),
    signal,
    true,
    workingMemory(signal),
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
      workingMemory(signal),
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

function spillsGroupedInput(selection: PreparedSelect, signal?: AbortSignal) {
  return aggregateSpillLimit(signal) !== undefined &&
    !automaticAggregateSpill(signal) &&
    Boolean(selection.grouping.keys.length || selection.grouping.sets);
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
  const preparedSource = prepareFilter(selection)
    ? prepareWhereRows(
      sourceRows, selection.residual, selection.context, signal,
    )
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
    const spillsGroups = spillsGroupedInput(selection, signal);
    if (aggregateNeedsPreparation && !spillsGroups) {
      input = prepareAggregateRows(
        input,
        selection.grouping.keys,
        selection.calls,
        selection.context,
        signal,
      );
    }
    const aggregateBatches = hasSubqueries &&
        !selection.grouping.sets && selection.source.batches
      ? preparedAggregateBatches(
        selection,
        selection.source,
        predicate,
        filterStep,
        aggregateNeedsPreparation,
        signal,
      )
      : undefined;
    input = spillsGroups && aggregateStep
      ? measureRows(aggregateStep, aggregation.execute(input, signal), signal)
      : aggregate(input, signal, aggregateBatches);
  }
  if (havingStep && having) {
    const expression = selection.havingExpression;
    if (expression &&
      hasSubqueryExpression(expression, selection.aggregateContext)) {
      input = prepareWhereRows(
        input, [expression], selection.aggregateContext, signal,
      );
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
        input, selection.windowInputs, selection.aggregateContext, signal,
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


function selectRows(
  selection: PreparedSelect,
  stages: SelectStages,
  project: (row: SqlRow) => SqlRow,
  projectBatches: ReturnType<typeof directBatches>,
  canSortBatches: boolean,
): (signal?: AbortSignal, maximumRank?: number) => SqlRows {
  const { source, predicate, limit, offset } = selection;
  const { limitStep, filterStep } = stages;
  const hasSubqueries = selection.subqueries.size > 0;
  return (signal, maximumRank) => {
    if (!limit) {
      return emptyLimitRows(limitStep, signal);
    }
    if (projectBatches) {
      return flattenBatches(projectBatches(signal), signal);
    }
    const sourceRows: SqlRows = {
      [Symbol.asyncIterator]() {
        const rows = selection.maximumInputRank && source.rowNumber
          ? source.rowNumber.rows(selection.maximumInputRank, signal)
          : source.rows(signal);
        return rows[Symbol.asyncIterator]();
      },
    };
    const statisticsRow = puffinDistinctAggregateRow(selection);
    let input = statisticsRow
      ? (async function* () {
        signal?.throwIfAborted();
        yield statisticsRow;
      })()
      : prepareSelectInputRows(
        selection, stages, sourceRows, signal, hasSubqueries, maximumRank,
      );
    const expressions = projectionExpressions(selection);
    if (
      expressions.some((expression) =>
        hasSubqueryExpression(expression, selection.resultContext),
      )
    ) {
      input = prepareProjectionRows(
        input, expressions, selection.resultContext,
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
  };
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
  } = selection;
  const {
    plan,
    aggregateStep,
    windowStep,
    sortStep,
    limitStep,
  } = stages;
  const project = (row: SqlRow) =>
    projections.map(({ evaluate }) => evaluate(row));
  const hasSubqueries = selection.subqueries.size > 0;
  const projectBatches = directBatches(
    selection, source, stages, project, predicate, hasSubqueries,
  );
  const canSortBatches = Boolean(
    sortStep && !aggregateStep && !windowStep &&
    !distinct && !(maximumInputRank && source.rowNumber) && source.batches,
  );
  const rows = selectRows(
    selection, stages, project, projectBatches, canSortBatches,
  );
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
      (!grouping.sets || grouping.emptySetMask !== undefined) && {
        emptyAggregate(groupKeys?: SqlRow) {
          const aggregateRow = aggregation.emptyRow();
          if (!grouping.sets || grouping.emptySetMask === undefined) {
            return project(aggregateRow);
          }
          const keyCount = grouping.keys.length;
          const width = grouping.visibleKeyCount;
          const keys = [
            ...Array.from({ length: width }, () => null),
            ...Array.from(
              { length: keyCount - width },
              (_, index) => groupKeys?.[index] ?? null,
            ),
          ];
          const all = (1n << BigInt(width)) - 1n;
          return project([
            ...aggregateRow,
            ...keys,
            all ^ grouping.emptySetMask,
          ]);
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
