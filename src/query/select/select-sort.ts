import { sortRows } from '../../runtime/ordering.ts';
import type { OrderedRow } from '../../runtime/ordering.ts';
import type { RowBatch } from '../../query-plan/plan.ts';
import { mapBatch, transformBatches } from '../../query-plan/plan.ts';
import type { SqlRow } from '../../values/values.ts';
import {
  measureBatches, measureColumnBatches, measureRows,
} from '../../runtime/profile.ts';
import { hasScanBudget } from '../../runtime/query-limits.ts';
import {
  isImplicitExecutionSignal, workingMemory,
} from '../../runtime/working-memory.ts';
import { cooperativeYieldsDisabled } from '../../runtime/cooperative.ts';
import {
  canonicalDistinctRow, distinctRows, projectRows,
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
    const rank = prepareColumnTopN(selection);
    if (rank) {
      const scanned = measureColumnBatches(
        filterStep || undefined, source.columnBatches(signal), signal,
      );
      const projected = measureColumnBatches(projectStep, scanned, signal);
      yield* await rank(projected, signal);
      return;
    }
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
