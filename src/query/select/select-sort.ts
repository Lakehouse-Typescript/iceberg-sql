import {
  orderedColumnBatches, rankColumnPartition,
} from 'spark-typescript/execution';
import {
  compileColumnExpression, type ColumnCursor,
} from '../../expression/expression.ts';
import { rankingHeap, sortRows } from '../../runtime/ordering.ts';
import type { OrderedRow } from '../../runtime/ordering.ts';
import type { Relation, RowBatch } from '../../query-plan/plan.ts';
import { mapBatch, transformBatches } from '../../query-plan/plan.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';
import {
  measureBatches, measureColumnBatches, measureRows,
} from '../../runtime/profile.ts';
import { hasScanBudget } from '../../runtime/query-limits.ts';
import {
  isImplicitExecutionSignal, workingMemory,
} from '../../runtime/working-memory.ts';
import { cooperativeYieldsDisabled } from '../../runtime/cooperative.ts';
import {
  bindWhere, canonicalDistinctRow, distinctRows,
    filterColumnBatches, projectRows,
} from './select-stream.ts';
import type { SqlRows } from './select-stream.ts';
import type { PreparedSelect, SelectStages } from './select-planner.ts';
import { prepareColumnTopN } from './top-n-column.ts';

const topNPartition = import.meta.url?.startsWith('file:')
  ? new URL(
      import.meta.url.endsWith('.ts')
        ? './top-n-partition.ts'
        : './top-n-partition.js',
      import.meta.url,
    )
  : undefined;

type ReadBatches = () => AsyncIterable<RowBatch, unknown, unknown> | undefined;

function canRunPartitionSort(signal?: AbortSignal): boolean {
  return !signal || ((isImplicitExecutionSignal(signal) ||
    cooperativeYieldsDisabled(signal)) &&
    !hasScanBudget(signal) && !workingMemory(signal));
}

export function projectResult(
  input: SqlRows,
  project: (row: SqlRow) => SqlRow,
  selection: PreparedSelect,
  stages: SelectStages,
  signal?: AbortSignal,
  batches?: ReadBatches,
): SqlRows {
  const { projectStep, distinctStep, sortStep } = stages;
  if (!sortStep) {
    const rows = measureRows(
      projectStep,
      projectRows(input, project),
      signal,
    );
    return distinctStep
      ? measureRows(
          distinctStep,
          distinctRows(rows, (row) => row, signal, canonicalDistinctRow),
          signal,
        )
      : rows;
  }
  const projected = measureRows(
    projectStep,
    projectRows(input, (row) => ({ row: project(row), input: row })),
    signal,
  );
  const rows = distinctStep
    ? measureRows(
        distinctStep,
        distinctRows(
          projected,
          ({ row }) => row,
          signal,
          (item) => ({ ...item, row: canonicalDistinctRow(item.row) }),
        ),
        signal,
      )
    : projected;
  return measureRows(
    sortStep,
    orderedResult(rows, project, selection, stages, signal, batches),
    signal,
  );
}

async function* orderedResult(
  projected: AsyncIterable<{ row: SqlRow; input: SqlRow }, unknown, unknown>,
  project: (row: SqlRow) => SqlRow,
  selection: PreparedSelect,
  { partitionSort, columnSort, filterStep, projectStep }: SelectStages,
  signal?: AbortSignal,
  batches?: ReadBatches,
): AsyncGenerator<SqlRow, void, unknown> {
  const { source, order, capacity, orderSlots } = selection;
  if (
    partitionSort &&
    topNPartition &&
    source.runColumnPartitions &&
    canRunPartitionSort(signal)
  ) {
    const parts = await source.runColumnPartitions<OrderedRow[]>(
      topNPartition,
      partitionSort,
      signal,
      filterStep ? [filterStep, projectStep] : [projectStep],
    );
    if (parts) {
      const batches = (async function* () {
        yield* parts;
      })();
      yield* sortRows(
        undefined,
        (row: OrderedRow) => row,
        order,
        capacity,
        signal,
        batches,
      );
      return;
    }
  }
  if (columnSort && source.columnBatches) {
    const prepared = prepareColumnTopN(selection);
    if (prepared) {
      const { rank, partitionTopN } = prepared;
      const scanned = measureColumnBatches(
        filterStep || undefined,
        source.columnBatches(signal, undefined, partitionTopN), signal,
      );
      const projected = measureColumnBatches(projectStep, scanned, signal);
      yield* await rank(projected, signal);
      return;
    }
  }
  if (
    source.columnBatches && !selection.aggregation && !selection.windows &&
    !selection.distinct && !selection.subqueries.size &&
    !(selection.maximumInputRank && source.rowNumber)
  ) {
    yield* sortColumns(
      selection, source.columnBatches, { filterStep, projectStep }, signal,
    );
    return;
  }
  const ordered = (row: SqlRow, input: SqlRow): OrderedRow => ({
    row,
    keys: order.map(({ evaluate }, index) => {
      const slot = orderSlots[index];
      return slot === undefined || slot < 0
        ? evaluate(input)
        : (row[slot] ?? null);
    }),
  });
  const inputBatches = batches?.();
  if (inputBatches) {
    const projectedBatches = transformBatches(
      inputBatches,
      (batch) => mapBatch(
        batch,
        (input) => ({ row: project(input), input }),
        signal,
      ),
      signal,
      true,
      workingMemory(signal),
    );
    yield* sortRows(
      undefined,
      ({ row, input }) => ordered(row, input),
      order,
      capacity,
      signal,
      measureBatches(projectStep, projectedBatches, signal),
    );
  } else {
    yield* sortRows(projected, ({ row, input }) => ordered(row, input),
      order, capacity, signal);
  }
}

async function* sortColumns(
  selection: PreparedSelect,
  read: NonNullable<Relation['columnBatches']>,
  { filterStep, projectStep }: Pick<SelectStages, 'filterStep' | 'projectStep'>,
  signal?: AbortSignal,
): AsyncGenerator<SqlRow, void, unknown> {
  const { source, order, orderItems, orderSlots,
    capacity, resultContext } = selection;
  const predicate = bindWhere(selection.residual, term =>
    compileColumnExpression(term, selection.context),
  );
  const projections = selection.items.map(({ expr }, index) => {
    const slot = selection.projections[index]?.slot;
    return slot === undefined
      ? { read: compileColumnExpression(expr, resultContext), defer: false }
      : {
          read: (cursor: ColumnCursor) =>
            cursor.vectors[slot]?.get(cursor.index) ?? null,
          defer: true,
        };
  });
  const keys = orderItems.map(({ by }, index) => {
    const slot = orderSlots[index];
    return slot !== undefined && slot >= 0
      ? { slot } : { read: compileColumnExpression(by, resultContext) };
  });
  const scanned = read.call(source,
    signal, undefined, undefined, predicate ? 'random' : 'sequential',
  );
  const filtered = predicate ? filterColumnBatches(scanned,
    predicate, signal) : scanned;
  const input = measureColumnBatches(filterStep, filtered, signal);
  if (capacity !== Infinity) {
    const memory = workingMemory(signal)?.reserve('TopN');
    try {
      const entries = await rankColumnPartition<SqlValue>(
        measureColumnBatches(projectStep, input, signal),
        rankingHeap(order, capacity, memory), projections, keys, signal,
      );
      for (const entry of entries) {
        signal?.throwIfAborted();
        yield entry.row;
      }
    } finally {
      memory?.release();
    }
    return;
  }
  const records = orderedColumnBatches<SqlValue>(input,
    projections, keys, signal);
  yield* sortRows(
    undefined, (entry: OrderedRow) => entry, order, capacity, signal,
    measureBatches(projectStep, records, signal),
  );
}
