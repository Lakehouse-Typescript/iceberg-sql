import type { Evaluate } from '../../expression/expression.ts';
import { forEachRow } from '../../query-plan/plan.ts';
import type { RowBatch } from '../../query-plan/plan.ts';
import { SqlLimitError } from '../../runtime/limits.ts';
import { workingMemory } from '../../runtime/working-memory.ts';
import { openAggregateSpill } from '../../runtime/aggregate-spill.ts';
import { findSpillRuntime } from '../../runtime/sqlite-spill.ts';
import { rowKey } from '../../values/values.ts';
import type { SqlRow } from '../../values/values.ts';
import { readSpilledGroups, reserveGroup } from './aggregate-groups.ts';
import type {
  Group, GroupOperations, SpillPreparation,
} from './aggregate-groups.ts';

export async function* executeAutomaticGroups(
  keys: readonly Evaluate[],
  operations: GroupOperations,
  input: AsyncIterable<SqlRow, unknown, unknown>,
  signal?: AbortSignal,
  batches?: AsyncIterable<RowBatch, unknown, unknown>,
  preparation?: SpillPreparation,
): AsyncGenerator<SqlRow, void, unknown> {
  const groups = new Map<string, Group>();
  const memory = workingMemory(signal)?.reserve('Aggregate');
  const storage: { spill?: ReturnType<typeof openAggregateSpill> } = {};
  const add = (row: SqlRow) => {
    signal?.throwIfAborted();
    const key = rowKey(keys.map((evaluate) => evaluate(row)));
    if (!storage.spill) {
      let group = groups.get(key);
      if (!group) {
        group = operations.initial(row);
        try {
          reserveGroup(memory, group, key);
        } catch (error) {
          if (!(error instanceof SqlLimitError) ||
              error.limitName !== 'maxWorkingMemoryBytes' ||
              !findSpillRuntime()) {
            throw error;
          }
          memory?.release();
          storage.spill = openAggregateSpill(signal);
          for (const [storedKey, stored] of groups) {
            storage.spill.add(storedKey, stored.row, undefined, undefined,
              stored.accumulators);
          }
          groups.clear();
        }
        if (!storage.spill) {
          groups.set(key, group);
        }
      }
      if (!storage.spill) {
        operations.accumulate(group, row, memory);
        return;
      }
    }
    storage.spill.add(key, row);
  };
  try {
    await forEachRow(() => input, batches, add, signal);
    if (storage.spill) {
      yield* readSpilledGroups(storage.spill, operations,
        (entry) => operations.initial(entry.row), operations.result,
        memory, signal, preparation);
    } else {
      for (const group of groups.values()) {
        signal?.throwIfAborted();
        yield operations.result(group);
      }
    }
  } finally {
    memory?.release();
    storage.spill?.close();
  }
}

