import { buildJoinIndex } from 'spark-typescript/execution/spill';
import { batchesFor } from '../../query-plan/plan.ts';
import { isWorkingMemoryLimit } from '../../runtime/limits.ts';
import { spillPolicy } from '../../runtime/sqlite-spill.ts';
import {
  automaticJoinSpill, valueBytes, type MemoryReservation,
} from '../../runtime/working-memory.ts';
import type { SqlValue } from '../../values/values.ts';
import { compileJoinColumnKey, hasHashKeys } from './join-keys.ts';
import { buildKey } from './join-matching.ts';
import type { JoinExecutionPlan, JoinInputPlan } from './join-execution.ts';

export function buildIndex(
  plan: JoinExecutionPlan,
  inputs: JoinInputPlan,
  signal?: AbortSignal,
  memory?: MemoryReservation,
) {
  const { build, buildFilters, keepBuild } = inputs;
  const [slot] = inputs.buildKeys;
  const keyType = slot === undefined ? undefined : build.columns[slot]?.type;
  const deduplicateBuildKeys = inputs.countBuildKeys &&
    (plan.type === 'SEMI JOIN' || plan.type === 'ANTI JOIN');
  const filterSlots = inputs.probe.supportsRuntimeFilter && !inputs.keepProbe &&
      inputs.probeKeys.length > 1
    ? inputs.buildKeys.filter((slot, i) => {
        const type = build.columns[slot]?.type;
        const probeSlot = inputs.probeKeys[i];
        return (type === 'integer' || type === 'bigint') &&
          probeSlot !== undefined &&
            inputs.probe.columns[probeSlot]?.type === type;
      })
    : [];
  return buildJoinIndex<SqlValue>({
    rows: () => build.rows(signal, buildFilters),
    batches: batchesFor(build, signal, buildFilters),
    ...(inputs.countBuildKeys && plan.keys.length > 0 &&
      !inputs.buildKeyExpressions &&
      build.columnBatches && {
        columnBatches: build.columnBatches(signal, buildFilters),
        columnKey: compileJoinColumnKey(
          build, inputs.buildKeys, plan.coercions, plan.keyNullsMatch,
        ),
        columnRow: !filterSlots.length ? undefined : (vectors, row) => {
          const values = new Array<SqlValue>(vectors.length).fill(null);
          for (const slot of filterSlots) {
            const vector = vectors[slot];
            if (!vector) {throw new RangeError('Missing build key vector');}
            values[slot] = vector.get(row);
          }
          return values;
        },
      }),
    key: hasHashKeys(plan.keys, plan.leftKeyExpressions)
      ? (row) => buildKey(plan, inputs, row)
      : undefined,
    keepBuild,
    denseKeys: inputs.buildKeys.length === 1 && !inputs.buildKeyExpressions &&
      (keyType === 'integer' || keyType === 'bigint'),
    memory,
    deduplicateBuildKeys,
    keyBytes: valueBytes,
    canSpill: (error) =>
      automaticJoinSpill(signal) && isWorkingMemoryLimit(error),
    policy: spillPolicy,
    countBuildKeys: inputs.countBuildKeys,
  }, signal);
}
