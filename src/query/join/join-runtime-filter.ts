import {
  addJoinFilter, propagateJoinFilters,
} from 'spark-typescript/execution';
import type {
  Relation,
  RuntimeFilters,
} from '../../query-plan/plan.ts';
import type { HashKey } from '../../values/values.ts';
import { hashKey } from '../../values/values.ts';
import {
  maxNarrowScanKeyColumns,
  maxRuntimeFilterSelectivity,
} from './join-policy.ts';
export { smallIndexKeyCap } from './join-policy.ts';
import {
  filterForKeys,
  filterKeyLimit,
  joinColumn,
  joinValue,
  rowsFor,
  standardRuntimeFilterKeyCap,
} from './join-keys.ts';
import type { BuildIndex, JoinInputPlan } from './join-execution.ts';
import {
  addMemoryTrackedSetValue,
} from '../../runtime/working-memory.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';

export function propagatedFilters(
  left: Relation,
  right: Relation,
  keys: readonly [number, number][],
  kept: readonly number[] | undefined,
  filters: RuntimeFilters | undefined,
) {
  return propagateJoinFilters(
    left.columns.length, keys, kept, filters,
    (l, r) => joinColumn(left.columns,
      l).type === joinColumn(right.columns, r).type,
  );
}

export function filteredSize(
  relation: Relation,
  filters: RuntimeFilters,
): number {
  if (!relation.supportsRuntimeFilter) {
    return rowsFor(relation);
  }
  return filters.reduce((rows, { column, values }) => {
    const distinct = joinColumn(relation.columns, column).distinctValues;
    return distinct
      ? rows * Math.min(maxRuntimeFilterSelectivity, values.length / distinct)
      : rows;
  }, rowsFor(relation));
}

export function columnProbeKey(
  input: JoinInputPlan,
  size: number,
  allowSmallIndex = false,
): number | undefined {
  const { build, buildKeys, probe, probeKeys, keepProbe } = input;
  const [probeKey] = probeKeys;
  const [buildKey] = buildKeys;
  if (
    keepProbe ||
    input.buildKeyExpressions !== undefined ||
    input.probeKeyExpressions !== undefined ||
    size === 0 ||
    probeKeys.length !== 1 ||
    probeKey === undefined ||
    buildKey === undefined ||
    !probe.columnBatches ||
    probe.plan.operator !== 'Scan' ||
    (!allowSmallIndex && probe.columns.length > maxNarrowScanKeyColumns) ||
    (!allowSmallIndex && size <= standardRuntimeFilterKeyCap)
  ) {
    return;
  }
  const type = joinColumn(probe.columns, probeKey).type;
  if (
    (type === 'integer' || type === 'bigint') &&
    type === joinColumn(build.columns, buildKey).type &&
    size <= filterKeyLimit(probe, probeKey)
  ) {
    return probeKey;
  }
}

function keyMembers(
  index: BuildIndex,
  slot: number,
  maximum: number,
  memory?: MemoryReservation,
): Set<HashKey> {
  const members = new Set<HashKey>();
  for (const bucket of index.values()) {
    if (Array.isArray(bucket)) {
      for (const entry of bucket) {
        const key = hashKey(joinValue(entry.row, slot));
        addMemoryTrackedSetValue(members, key, memory);
        if (members.size > maximum) {return members;}
      }
    } else {
      const key = hashKey(joinValue(bucket.row, slot));
      addMemoryTrackedSetValue(members, key, memory);
    }
    if (members.size > maximum) {
      break;
    }
  }
  return members;
}

export function addBuildFilters(
  {
    build, buildKeys, buildKeyExpressions, probe, probeKeys, probeFilters,
  }: JoinInputPlan,
  index: BuildIndex,
  memory?: MemoryReservation,
): void {
  for (const [keyIndex, position] of probeKeys.entries()) {
    const type = joinColumn(probe.columns, position).type;
    const source = buildKeys[keyIndex];
    if (
      source === undefined ||
      (type !== 'integer' && type !== 'bigint') ||
      type !== joinColumn(build.columns, source).type
    ) {
      continue;
    }
    const values =
      probeKeys.length > 1 || buildKeyExpressions !== undefined
        ? keyMembers(
          index,
          source,
          filterKeyLimit(probe, position),
          memory,
        )
        : index;
    const candidate = filterForKeys(probe, position, values);
    if (candidate) {
      memory?.adjust(
        memoryEstimateBytes.container +
          candidate.values.length * memoryEstimateBytes.hashEntryKey,
      );
      addJoinFilter(probeFilters, candidate);
    }
  }
}
