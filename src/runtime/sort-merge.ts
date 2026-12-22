import { requireValue } from '../shared/require-value.ts';
import type { openSortSpill, SortSpillRow } from './sort-spill.ts';
import type { MemoryReservation } from './working-memory.ts';
import { rowBytes } from './working-memory.ts';
import { memoryEstimateBytes } from './memory-estimates.ts';
import { cooperativeYield, cooperativeYieldInterval } from './cooperative.ts';

type CompareSortRows = (left: SortSpillRow, right: SortSpillRow) => number;

export function rankedBytes({ row, keys }: SortSpillRow): number {
  return rowBytes(row) + rowBytes(keys) + memoryEstimateBytes.rankedEntry;
}


export async function* mergeSortRuns(
  store: ReturnType<typeof openSortSpill>,
  ids: readonly number[],
  compareRows: CompareSortRows,
  memory: MemoryReservation | undefined,
  signal: AbortSignal | undefined,
): AsyncGenerator<SortSpillRow> {
  const readers = ids.map((id) => store.rows(id));
  const heads: (SortSpillRow | undefined)[] = [];
  function advance(index: number) {
    const next = requireValue(readers[index], 'Missing sort reader').next();
    if (!next.done) {
      memory?.adjust(rankedBytes(next.value));
      heads[index] = next.value;
    } else {
      heads[index] = undefined;
    }
  }
  try {
    for (let index = 0; index < readers.length; index++) {advance(index);}
    let emitted = 0;
    for (;;) {
      signal?.throwIfAborted();
      let best = -1;
      for (let index = 0; index < heads.length; index++) {
        const head = heads[index];
        if (head && (best < 0 || compareRows(
          head, requireValue(heads[best], 'Missing sort head'),
        ) < 0)) {
          best = index;
        }
      }
      if (best < 0) {return;}
      const entry = requireValue(heads[best], 'Missing sort head');
      memory?.adjust(-rankedBytes(entry));
      heads[best] = undefined;
      yield entry;
      advance(best);
      if (++emitted % cooperativeYieldInterval === 0) {
        await cooperativeYield(signal);
      }
    }
  } finally {
    for (const reader of readers) {reader.return();}
    memory?.release();
  }
}

export type SortRun = { id: number; maxBytes: number };

export async function compactSortRuns(
  store: ReturnType<typeof openSortSpill>,
  runs: SortRun[],
  compareRows: CompareSortRows,
  memory: MemoryReservation | undefined,
  signal: AbortSignal | undefined,
  availableBytes: number,
): Promise<SortRun[]> {
  let current = runs;
  let maxBytes = 1;
  for (const run of current) {
    maxBytes = Math.max(maxBytes, run.maxBytes);
  }
  const fanIn = Math.max(
    2, Math.min(32, Math.floor(availableBytes / maxBytes)),
  );
  while (current.length > fanIn) {
    const next: SortRun[] = [];
    for (let index = 0; index < current.length; index += fanIn) {
      const group = current.slice(index, index + fanIn);
      if (group.length === 1) {
        next.push(requireValue(group[0], 'Missing sort run'));
        continue;
      }
      const id = store.startRun();
      let offset = 0;
      let groupMax = 0;
      for (const run of group) {
        groupMax = Math.max(groupMax, run.maxBytes);
      }
      for await (const entry of mergeSortRuns(
        store, group.map((run) => run.id), compareRows, memory, signal,
      )) {
        store.add(id, offset++, entry);
      }
      for (const run of group) {
        store.removeRun(run.id);
      }
      next.push({ id, maxBytes: groupMax });
    }
    current = next;
  }
  return current;
}

