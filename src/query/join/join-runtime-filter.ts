import type {
  Relation,
  RuntimeFilter,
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
import type { MemoryReservation } from '../../runtime/working-memory.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';

function addFilter(filters: RuntimeFilter[], filter: RuntimeFilter): void {
  const position = filters.findIndex(
    ({ column }) => column === filter.column,
  );
  const previous = filters[position];
  if (!previous) {
    filters.push(filter);
  } else if (filter.values.length < previous.values.length) {
    filters[position] = filter;
  }
}

export function propagatedFilters(
  left: Relation,
  right: Relation,
  keys: readonly [number, number][],
  kept: readonly number[] | undefined,
  filters: RuntimeFilters | undefined,
) {
  const leftFilters: RuntimeFilter[] = [];
  const rightFilters: RuntimeFilter[] = [];
  const leftWidth = left.columns.length;
  for (const filter of filters ?? []) {
    const slot = kept?.[filter.column] ?? filter.column;
    const leftSide = slot < leftWidth;
    const position = leftSide ? slot : slot - leftWidth;
    const pair = keys.find((key) => key[leftSide ? 0 : 1] === position);
    const shared =
      pair &&
      joinColumn(left.columns, pair[0]).type ===
        joinColumn(right.columns, pair[1]).type;
    if (leftSide) {
      addFilter(leftFilters, { ...filter, column: position });
      if (pair && shared) {
        addFilter(rightFilters, { ...filter, column: pair[1] });
      }
    } else {
      addFilter(rightFilters, { ...filter, column: position });
      if (pair && shared) {
        addFilter(leftFilters, { ...filter, column: pair[0] });
      }
    }
  }
  return { leftFilters, rightFilters };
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
        if (!members.has(key)) {
          memory?.value(key, memoryEstimateBytes.hashEntryKey);
          members.add(key);
        }
      }
    } else {
      const key = hashKey(joinValue(bucket.row, slot));
      if (!members.has(key)) {
        memory?.value(key, memoryEstimateBytes.hashEntryKey);
        members.add(key);
      }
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
      addFilter(probeFilters, candidate);
    }
  }
}
