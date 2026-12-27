import {
  borrowedColumnProjections, computedColumnBatches, projectedRowBatches,
  flattenBatches, pageColumnBatches,
} from 'spark-typescript/execution';
import { compileColumnExpression } from '../../expression/expression.ts';
import type { Expr, SelectFromStatement } from '../../parser/ast.ts';
import type {
  ColumnCursor, SubqueryExpression,
} from '../../expression/expression.ts';
import type { ReadCount, Relation, RowBatch } from '../../query-plan/plan.ts';
import { truth, type SqlRow } from '../../values/values.ts';
import {
  measureBatches, measureColumnBatches, measureRows, profiled,
} from '../../runtime/profile.ts';
import { estimateSqlFilterRows } from '../../query-plan/filter-estimate.ts';
import { lowerDirectProjection } from './select-projection.ts';
import type { SelectInput, PreparedSelect } from './select-planner.ts';
import { prepareSelect, selectStages } from './select-planner.ts';
import { selectRuntime } from './select-runtime.ts';
import {
  bindWhere, distinctProjection, filterColumnBatches, paginate,
} from './select-stream.ts';
import { estimatePageRows } from './select-shaping.ts';
import { sortRows } from '../../runtime/ordering.ts';
import { workingMemory } from '../../runtime/working-memory.ts';

function computedProjection(
  selection: PreparedSelect,
  read: NonNullable<Relation['columnBatches']>,
  stages: ReturnType<typeof selectStages>,
) {
  const { items, source, resultContext, residual, context } = selection;
  const { filterStep, projectStep, limitStep } = stages;
  const { offset, limit } = selection;
  const expressions = items.map(({ expr, sourceSlot }) => {
    if (sourceSlot !== undefined) {
      return (cursor: ColumnCursor) =>
        cursor.vectors[sourceSlot]?.get(cursor.index) ?? null;
    }
    return compileColumnExpression(expr, resultContext);
  });
  const predicate = bindWhere(residual,
    term => compileColumnExpression(term, context));
  const { distinctStep } = stages;
  if (distinctStep) {
    const keep = predicate
      ? (cursor: ColumnCursor) => truth(predicate(cursor)) === true
      : undefined;
    return {
      async *rows(signal?: AbortSignal) {
        if (!limit) {return;}
        const projected: AsyncIterable<RowBatch, void, unknown> =
          borrowedColumnProjections(
            read.call(source, signal), expressions, keep, signal,
          );
        const selected = filterStep
          ? measureBatches(filterStep, projected, signal)
          : projected;
        const batches = measureBatches(projectStep, selected, signal);
        const unique = measureRows(
          distinctStep, distinctProjection(batches, signal), signal,
        );
        const { order, capacity, distinctSlots } = selection;
        const sorted = stages.sortStep
          ? measureRows(stages.sortStep, sortRows(
            unique,
            (row: SqlRow) =>
              ({ row, keys: distinctSlots.map(slot => row[slot] ?? null) }),
            order, capacity, signal,
          ), signal)
          : unique;
        yield* limitStep
          ? measureRows(limitStep, paginate(sorted, offset, limit), signal)
          : sorted;
      },
    };
  }
  async function* filtered(signal?: AbortSignal) {
    if (!limit) {return;}
    const batches = read.call(source, signal);
    const selected = predicate
      ? filterColumnBatches(batches, predicate, signal, offset + limit)
      : batches;
    yield* measureColumnBatches(filterStep, selected, signal);
  }
  const input = (signal?: AbortSignal) => {
    const selected = filtered(signal);
    if (!limitStep) {return selected;}
    // OFFSET discards projected rows, so skipped expressions can still fail.
    return pageColumnBatches(selected, offset,
      limit, signal, (vectors, index) => {
      const cursor = { vectors, index };
      for (const evaluate of expressions) {evaluate(cursor);}
    });
  };
  const batches = (signal?: AbortSignal) => {
    const projected = measureBatches(
      projectStep, projectedRowBatches(input(signal),
        expressions, signal), signal,
    );
    return limitStep ? measureBatches(limitStep, projected, signal) : projected;
  };
  return {
    batches,
    rows: (signal?: AbortSignal) => flattenBatches(batches(signal), signal),
    columnBatches: (
      signal?: AbortSignal,
      _filters?: unknown,
      _topN?: unknown,
      access?: 'random' | 'sequential',
    ) =>
      measureColumnBatches(limitStep, measureColumnBatches(
        projectStep, computedColumnBatches(
          input(signal), expressions, signal, access, workingMemory(signal),
        ),
        signal,
      ), signal),
  };
}

export { expandColumns, selectedName, queryBound } from './select-shaping.ts';
export type { SelectInput } from './select-planner.ts';

function countSource({ countRows, residual, source }: SelectInput) {
  return countRows ?? (!residual.length ? source.countRows : undefined);
}

function countOnly(
  selection: PreparedSelect,
  countRows: ReadCount | undefined,
): Relation | undefined {
  const {
    subqueries,
    grouping,
    having,
    order,
    distinct,
    calls,
    items,
    columns,
    limit,
    offset,
    source,
  } = selection;
  const [count] = calls;
  if (
    countRows &&
    !subqueries.size &&
    !grouping.keys.length &&
    !grouping.sets &&
    !having &&
    !order.length &&
    !distinct &&
    calls.length === 1 &&
    items.length === 1 &&
    items[0]?.expr === count &&
    count &&
    count.function.name === 'count' &&
    !count.filter &&
    !count.distinct &&
    count.args[0]?.type === 'ref' &&
    count.args[0].name === '*' &&
    !count.args[0].table
  ) {
    return profiled({
      columns,
      estimatedRows: limit && !offset ? 1 : 0,
      plan: { operator: 'CountRows', inputs: [source.plan] },
      async *rows(signal) {
        if (limit && !offset) {
          yield [await countRows(signal)];
        }
      },
    });
  }
}

export function selectRelation(
  statement: SelectFromStatement,
  input: SelectInput,
  parameters: SqlRow,
  subqueries: ReadonlyMap<Expr, SubqueryExpression>,
  includeEmptyAggregate: boolean,
  maxStringLength: number,
): Relation {
  const { source, residual, wholeWherePushed } = input;
  const selection = prepareSelect(
    statement,
    source,
    residual,
    parameters,
    subqueries,
    maxStringLength,
  );
  const quickCount = countOnly(selection, countSource(input));
  if (quickCount) {
    return quickCount;
  }
  const {
    predicate,
    aggregation,
    grouping,
    windows,
    distinct,
    order,
    limit,
    offset,
    columns,
    projections,
    sourceColumns,
  } = selection;
  let rows = source.estimatedRows;
  if (!aggregation) {
    rows = estimateSqlFilterRows(rows, source.columns, residual, parameters);
  } else if (!grouping.keys.length && !grouping.sets) {
    rows = 1;
  }
  const estimatedRows = estimatePageRows(rows, limit, offset);
  const slots = projections.map(({ slot }) => slot);
  if (
    !subqueries.size &&
    (source.projectSlots || sourceColumns) &&
    !aggregation &&
    !windows &&
    !distinct &&
    !order.length &&
    slots.every((slot): slot is number => slot !== undefined)
  ) {
    return lowerDirectProjection(
      {
        source,
        slots,
        columns,
        estimatedRows,
        residual,
        parameters,
        maxStringLength,
        limit,
        offset,
        filterPlan: statement.where
          ? { detail: wholeWherePushed ? 'scan predicate' : undefined }
          : undefined,
      },
      predicate,
    );
  }
  const stages = selectStages(selection, input);
  const relation = selectRuntime(
    selection,
    stages,
    estimatedRows,
    includeEmptyAggregate,
  );
  const readColumnBatches = source.columnBatches;
  if (
    readColumnBatches &&
    !aggregation &&
    !windows &&
    (!order.length || distinct) &&
    !subqueries.size
  ) {
    return {
      ...relation,
      ...computedProjection(selection, readColumnBatches, stages),
    };
  }
  return relation;
}
