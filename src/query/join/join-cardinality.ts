import type { Relation, ReadCount } from '../../query-plan/plan.ts';
import type { HashKey } from '../../values/values.ts';
import { hashKey } from '../../values/values.ts';
import { requireValue } from '../../shared/require-value.ts';
import { workingMemory } from '../../runtime/working-memory.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import {
  cooperativeYield, cooperativeYieldInterval, cooperativeYieldsEnabled,
} from '../../runtime/cooperative.ts';
import type { JoinExecutionPlan } from './join-execution.ts';
import { joinColumn } from './join-keys.ts';

async function visitKeys(
  source: Relation,
  slot: number,
  visit: (key: HashKey) => void,
  signal?: AbortSignal,
): Promise<void> {
  const scan = requireValue(source.columnBatches, 'Missing join column scan');
  let work = 0;
  signal?.throwIfAborted();
  for await (const { rowCount, vectors } of scan.call(source, signal)) {
    const vector = requireValue(vectors[slot], 'Missing join key vector');
    signal?.throwIfAborted();
    for (let row = 0; row < rowCount; row++) {
      if (++work % cooperativeYieldInterval === 0 && signal) {
        signal.throwIfAborted();
        if (cooperativeYieldsEnabled(signal)) {
          await cooperativeYield(signal);
        }
      }
      const value = vector.get(row);
      if (value !== null) {
        visit(hashKey(value));
      }
    }
  }
  signal?.throwIfAborted();
}

export function countEquiJoin(plan: JoinExecutionPlan): ReadCount | undefined {
  const [key] = plan.keys;
  if (
    plan.type !== 'INNER JOIN' || !key || plan.keys.length !== 1 ||
    plan.predicates.length || plan.named || plan.leftKeyExpressions ||
    !plan.left.columnBatches || !plan.right.columnBatches
  ) {
    return;
  }
  const [leftKey, rightKey] = key;
  const type = joinColumn(plan.left.columns, leftKey).type;
  if (
    (type !== 'integer' && type !== 'bigint') ||
    type !== joinColumn(plan.right.columns, rightKey).type
  ) {
    return;
  }
  const build = plan.defaultBuildRight ? plan.right : plan.left;
  const probe = plan.defaultBuildRight ? plan.left : plan.right;
  return async (signal) => {
    const memory = workingMemory(signal)?.reserve('HashJoinCount');
    const counts = new Map<HashKey, number | bigint>();
    let total = 0n;
    try {
      memory?.adjust(memoryEstimateBytes.container);
      const buildKey = plan.defaultBuildRight ? rightKey : leftKey;
      const probeKey = plan.defaultBuildRight ? leftKey : rightKey;
      await visitKeys(build, buildKey, (key) => {
        const previous = counts.get(key);
        if (previous === undefined) {
          memory?.value(key, memoryEstimateBytes.hashEntryKey);
          memory?.adjust(memoryEstimateBytes.hashEntryValue);
          counts.set(key, 1);
        } else if (typeof previous === 'bigint') {
          counts.set(key, previous + 1n);
        } else {
          counts.set(key, previous === Number.MAX_SAFE_INTEGER
            ? BigInt(previous) + 1n
            : previous + 1);
        }
      }, signal);
      await visitKeys(probe, probeKey, (key) => {
        const count = counts.get(key);
        if (count !== undefined) {
          total += BigInt(count);
        }
      }, signal);
      return total;
    } finally {
      memory?.release();
    }
  };
}
