import { batchesFor, forEachRow } from '../../query-plan/plan.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import { SqlLimitError } from '../../runtime/limits.ts';
import { openJoinSpill } from '../../runtime/join-spill.ts';
import { findSpillRuntime } from '../../runtime/sqlite-spill.ts';
import {
  automaticJoinSpill,
  valueBytes,
  type MemoryReservation,
} from '../../runtime/working-memory.ts';
import type { HashKey, SqlRow } from '../../values/values.ts';
import { evaluatedJoinKey, hasHashKeys, joinKey } from './join-keys.ts';
import type {
  JoinEntry,
  JoinExecutionPlan,
  JoinInputPlan,
} from './join-execution.ts';

function reserveBuildRow(
  row: SqlRow,
  key: HashKey | null,
  memory: MemoryReservation | undefined,
  signal: AbortSignal | undefined,
  hasKeys: boolean,
): ReturnType<typeof openJoinSpill> | undefined {
  try {
    memory?.row(row, memoryEstimateBytes.joinResultRow + valueBytes(key));
  } catch (error) {
    if (
      !hasKeys ||
      !automaticJoinSpill(signal) ||
      !(error instanceof SqlLimitError) ||
      !findSpillRuntime()
    ) {
      throw error;
    }
    memory?.release();
    return openJoinSpill(signal);
  }
}

function spillExistingRows(
  spill: ReturnType<typeof openJoinSpill>,
  keepBuild: boolean,
  all: JoinEntry[],
  index: Map<HashKey, JoinEntry | JoinEntry[]>,
): void {
  if (keepBuild) {
    for (const entry of all) {
      spill.add(entry.key ?? null, entry.row);
    }
    return;
  }
  for (const [key, bucket] of index) {
    const entries = Array.isArray(bucket) ? bucket : [bucket];
    for (const entry of entries) {
      spill.add(key, entry.row);
    }
  }
}

export async function buildIndex(
  plan: JoinExecutionPlan,
  inputs: JoinInputPlan,
  signal?: AbortSignal,
  memory?: MemoryReservation,
) {
  const { build, buildKeys, buildFilters, keepBuild } = inputs;
  const all: JoinEntry[] = [];
  const index = new Map<HashKey, JoinEntry | JoinEntry[]>();
  const hasKeys = hasHashKeys(plan.keys, plan.leftKeyExpressions);
  let spill: ReturnType<typeof openJoinSpill> | undefined;
  let built = 0;
  function add(row: SqlRow): void {
    let key: HashKey | null = null;
    if (hasKeys) {
      key = inputs.buildKeyExpressions
        ? evaluatedJoinKey(
            row,
            inputs.buildKeyExpressions,
            plan.expressionCoercions,
            plan.keyNullsMatch,
          )
        : joinKey(row, buildKeys, plan.coercions);
    }
    if (hasKeys && key === null && !keepBuild) {
      return;
    }
    if (!spill) {
      spill = reserveBuildRow(row, key, memory, signal, hasKeys);
      if (spill) {
        spillExistingRows(spill, keepBuild, all, index);
        all.length = 0;
        index.clear();
      }
    }
    built++;
    if (spill) {
      spill.add(key, row);
      return;
    }
    const entry: JoinEntry = keepBuild ? { row, key } : { row };
    if (keepBuild || !hasKeys) {
      all.push(entry);
    }
    if (key === null) {
      return;
    }
    const bucket = index.get(key);
    if (!bucket) {
      index.set(key, entry);
    } else if (Array.isArray(bucket)) {
      bucket.push(entry);
    } else {
      index.set(key, [bucket, entry]);
    }
  }
  const batches = batchesFor(build, signal, buildFilters);
  try {
    await forEachRow(
      () => build.rows(signal, buildFilters),
      batches,
      add,
      signal,
    );
  } catch (error) {
    spill?.close();
    throw error;
  }
  if (spill) {
    return { kind: 'spill' as const, spill, built };
  }
  return { kind: 'memory' as const, all, index };
}
