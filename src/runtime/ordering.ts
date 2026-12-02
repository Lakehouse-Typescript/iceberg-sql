import { compileExpression } from '../expression/expression.ts';
import type { Evaluate, ExpressionContext } from '../expression/expression.ts';
import type { OrderBy } from '../parser/ast.ts';
import { forEachRow } from '../query-plan/plan.ts';
import type { RowBatch } from '../query-plan/plan.ts';
import { compare } from '../values/values.ts';
import type { SqlRow, SqlValue } from '../values/values.ts';
import { requireValue } from '../shared/require-value.ts';
import { rowBytes, workingMemory } from './working-memory.ts';
import { memoryEstimateBytes } from './memory-estimates.ts';
import type { MemoryReservation } from './working-memory.ts';
import {
  cooperativeYield,
  cooperativeYieldInterval,
  cooperativeYieldsDisabled,
  cooperativeYieldsEnabled,
} from './cooperative.ts';

export interface OrderKey {
  readonly evaluate: Evaluate;
  readonly direction: 1 | -1;
  readonly nullsFirst: boolean;
}

export function orderKey(
  { order, nulls }: Pick<OrderBy, 'order' | 'nulls'>,
  evaluate: Evaluate,
): OrderKey {
  return {
    evaluate,
    direction: order === 'DESC' ? -1 : 1,
    nullsFirst: nulls === 'FIRST' || (nulls === undefined && order !== 'DESC'),
  };
}

export function orderKeys(
  items: readonly OrderBy[],
  context: ExpressionContext,
): OrderKey[] {
  return items.map((item) =>
    orderKey(item, compileExpression(item.by, context)),
  );
}

export function compareKey(
  a: SqlValue,
  b: SqlValue,
  { direction, nullsFirst }: OrderKey,
): number {
  if (a === null || b === null) {
    if (a === b) {
      return 0;
    }
    if ((a === null) === nullsFirst) {
      return -1;
    }
    return 1;
  }
  return compare(a, b) * direction;
}

export function compareOrder(
  left: SqlRow,
  right: SqlRow,
  order: readonly OrderKey[],
): number {
  let index = 0;
  for (const key of order) {
    const comparison = compareKey(
      requireValue(left[index], 'Missing left order key'),
      requireValue(right[index], 'Missing right order key'),
      key,
    );
    if (comparison) {
      return comparison;
    }
    index++;
  }
  return 0;
}

export function orderCapacity(limit: number, offset: number): number {
  return Number.isSafeInteger(limit + offset) ? limit + offset : Infinity;
}

export interface OrderedRow {
  readonly row: SqlRow;
  readonly keys: SqlRow;
}

interface RankedRow extends OrderedRow {
  readonly position: number;
}

type CompareRows = (left: RankedRow, right: RankedRow) => number;

export function sortInterruptibly<T>(
  values: T[],
  compareValues: (left: T, right: T) => number,
  signal?: AbortSignal,
): T[] | Promise<T[]> {
  if (!signal) {
    return values.sort(compareValues);
  }
  const abortSignal = signal;
  if (cooperativeYieldsDisabled(abortSignal)) {
    abortSignal.throwIfAborted();
    values.sort(compareValues);
    abortSignal.throwIfAborted();
    return values;
  }
  return (async () => {
    let operations = 0;
    function checkpoint(): boolean {
      abortSignal.throwIfAborted();
      if (
        ++operations % cooperativeYieldInterval === 0 &&
        cooperativeYieldsEnabled(abortSignal)
      ) {
        return true;
      }
      return false;
    }
    function siftDown(start: number, end: number): number | undefined {
      let root = start;
      for (;;) {
        if (checkpoint()) {
          return root;
        }
        const left = 2 * root + 1;
        if (left >= end) {
          return;
        }
        let child = left;
        const right = left + 1;
        if (right < end) {
          if (
            compareValues(
              requireValue(values[left], 'Missing left sort value'),
              requireValue(values[right], 'Missing right sort value'),
            ) < 0
          ) {
            child = right;
          }
        }
        if (
          compareValues(
            requireValue(values[root], 'Missing root sort value'),
            requireValue(values[child], 'Missing child sort value'),
          ) >= 0
        ) {
          return;
        }
        [values[root], values[child]] = [
          requireValue(values[child], 'Missing child sort value'),
          requireValue(values[root], 'Missing root sort value'),
        ];
        root = child;
      }
    }
    for (let start = Math.floor(values.length / 2) - 1; start >= 0; start--) {
      let root: number | undefined = start;
      while (root !== undefined) {
        root = siftDown(root, values.length);
        if (root !== undefined) {
          await cooperativeYield(abortSignal);
        }
      }
    }
    for (let end = values.length - 1; end > 0; end--) {
      if (checkpoint()) {
        await cooperativeYield(abortSignal);
      }
      [values[0], values[end]] = [
        requireValue(values[end], 'Missing final sort value'),
        requireValue(values[0], 'Missing root sort value'),
      ];
      let root: number | undefined = 0;
      while (root !== undefined) {
        root = siftDown(root, end);
        if (root !== undefined) {
          await cooperativeYield(abortSignal);
        }
      }
    }
    abortSignal.throwIfAborted();
    return values;
  })();
}

function pushRanked(
  heap: RankedRow[],
  entry: RankedRow,
  compareRows: CompareRows,
): void {
  let index = heap.length;
  heap.push(entry);
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    const previous = requireValue(heap[parent], 'Missing heap parent');
    if (compareRows(previous, entry) >= 0) {
      break;
    }
    heap[index] = previous;
    index = parent;
  }
  heap[index] = entry;
}

function replaceWorst(
  heap: RankedRow[],
  entry: RankedRow,
  compareRows: CompareRows,
): void {
  let index = 0;
  for (;;) {
    const left = index * 2 + 1;
    const first = heap[left];
    if (!first) {
      break;
    }
    const second = heap[left + 1];
    const useSecond = second && compareRows(first, second) < 0;
    const child = useSecond ? second : first;
    if (compareRows(entry, child) >= 0) {
      break;
    }
    heap[index] = child;
    index = useSecond ? left + 1 : left;
  }
  heap[index] = entry;
}

function rankedBytes({ row, keys }: RankedRow): number {
  return rowBytes(row) + rowBytes(keys) + memoryEstimateBytes.rankedEntry;
}

export function rankingHeap(
  order: readonly OrderKey[],
  capacity: number,
  memory?: MemoryReservation,
) {
  const compareRows: CompareRows = (left, right) =>
    compareOrder(left.keys, right.keys, order) ||
    left.position - right.position;
  const rows: RankedRow[] = [];
  function worstFor(
    keys: SqlRow,
    position: number,
  ): RankedRow | undefined | null {
    if (!capacity) {
      return null;
    }
    const worst = rows.length === capacity
      ? requireValue(rows[0], 'Missing worst row')
      : undefined;
    if (worst && (
      compareOrder(keys, worst.keys, order) || position - worst.position
    ) >= 0) {
      return null;
    }
    return worst;
  }
  function insert(entry: RankedRow, worst: RankedRow | undefined): void {
    memory?.adjust(rankedBytes(entry) - (worst ? rankedBytes(worst) : 0));
    if (worst) {
      replaceWorst(rows, entry, compareRows);
    } else if (capacity === Infinity) {
      rows.push(entry);
    } else {
      pushRanked(rows, entry, compareRows);
    }
  }
  return {
    add(row: SqlRow, keys: SqlRow, position: number) {
      const worst = worstFor(keys, position);
      if (worst === null) {
        return;
      }
      insert({ row, keys, position }, worst);
    },
    addLazy(
      keys: SqlRow,
      position: number,
      createRow: () => SqlRow,
    ) {
      const worst = worstFor(keys, position);
      if (worst === null) {
        return;
      }
      insert({ row: createRow(), keys: keys.slice(), position }, worst);
    },
    sorted: (signal?: AbortSignal) =>
      sortInterruptibly(rows, compareRows, signal),
  };
}

async function rankRows<Input>(
  input: AsyncIterable<Input, unknown, unknown> | undefined,
  project: (value: Input) => OrderedRow,
  order: readonly OrderKey[],
  capacity: number,
  signal?: AbortSignal,
  batches?: AsyncIterable<RowBatch<Input>, unknown, unknown>,
  memory?: MemoryReservation,
): Promise<RankedRow[]> {
  if (!capacity) {
    return [];
  }
  const ranked = rankingHeap(order, capacity, memory);
  let position = 0;
  const add = (value: Input) => {
    signal?.throwIfAborted();
    const { row, keys } = project(value);
    ranked.add(row, keys, position++);
  };
  await forEachRow(
    () => requireValue(input, 'Missing order input'),
    batches,
    add,
    signal,
  );
  return await ranked.sorted(signal);
}

export async function* sortRows<Input>(
  input: AsyncIterable<Input, unknown, unknown> | undefined,
  project: (value: Input) => OrderedRow,
  order: readonly OrderKey[],
  capacity: number,
  signal?: AbortSignal,
  batches?: AsyncIterable<RowBatch<Input>, unknown, unknown>,
): AsyncGenerator<SqlRow, void, unknown> {
  const memory = workingMemory(signal)?.reserve(
    capacity === Infinity ? 'Sort' : 'TopN',
  );
  try {
    const rows: (RankedRow | undefined)[] = await rankRows(
      input, project, order, capacity, signal, batches, memory,
    );
    for (let index = 0; index < rows.length; index++) {
      signal?.throwIfAborted();
      const entry = requireValue(rows[index], 'Missing sorted row');
      rows[index] = undefined;
      memory?.adjust(-rankedBytes(entry));
      const { row } = entry;
      yield row;
    }
  } finally {
    memory?.release();
  }
}
