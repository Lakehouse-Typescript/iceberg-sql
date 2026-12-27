import type { JoinExecutionPlan } from './join-execution.ts';
import { joinKey, joinValue } from './join-keys.ts';
import type {
  FactorizedAggregateGroup,
  FactorizedNumericGroup,
  Relation,
} from '../../query-plan/plan.ts';
import { requireValue } from '../../shared/require-value.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import {
  hasJoinBudget, hasScanBudget, recordJoinComparison,
} from '../../runtime/query-limits.ts';
import {
  decimal as decimalValue, exactInteger, isDecimal, hashKey,
  rowKey,
} from '../../values/values.ts';
import type {
  ComparisonCoercion,
  HashKey,
  SqlRow,
  SqlValue,
} from '../../values/values.ts';
import {
  addMemoryTrackedSetValue,
  joinSpillLimit, automaticJoinSpill,
  workingMemory,
} from '../../runtime/working-memory.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';
import {
  cooperativeYield,
  cooperativeYieldInterval,
  cooperativeYieldsEnabled,
} from '../../runtime/cooperative.ts';

interface FactorizedGroup {
  readonly values: SqlRow;
  readonly distinct: Map<HashKey, SqlValue>;
  count: number | bigint;
  numeric?: { sum: bigint | null; absolute: bigint };
}

interface SummaryNumeric {
  readonly side: 'left' | 'right';
  readonly slot: number;
  read(value: SqlValue): bigint | null;
}

type FactorizedGroups = Map<HashKey, Map<string, FactorizedGroup>>;

type JoinSlot = {
  readonly side: 'left' | 'right';
  readonly slot: number;
  readonly column: Relation['columns'][number];
};

interface GroupedJoinSlot {
  readonly outputSlot: number;
  readonly input: JoinSlot;
}

interface FactorizedLayout {
  readonly width: number;
  readonly groupingSlots: readonly number[];
  readonly grouped: readonly GroupedJoinSlot[];
  readonly distinctSlot: number | undefined;
  readonly distinct: JoinSlot | undefined;
  readonly leftGrouping: readonly number[];
  readonly rightGrouping: readonly number[];
  readonly leftDistinct: number | undefined;
  readonly rightDistinct: number | undefined;
  readonly leftGroupIndex: ReadonlyMap<number, number>;
  readonly rightGroupIndex: ReadonlyMap<number, number>;
}

interface SummaryPair {
  readonly left: FactorizedGroup;
  readonly right: FactorizedGroup;
}

interface FactorizedResult {
  readonly row: SqlRow;
  rowCount: bigint;
  readonly distinct: Set<HashKey>;
}

function factorizedPlan(plan: JoinExecutionPlan): boolean {
  return Boolean(
    plan.keys.length &&
      !plan.leftKeyExpressions &&
      !plan.keyNullsMatch?.some(Boolean) &&
      !plan.named &&
      !plan.predicates.length &&
      !plan.preserveLeft &&
      !plan.preserveRight,
  );
}

function locateSlot(
  plan: JoinExecutionPlan,
  width: number,
  outputSlot: number,
): JoinSlot | undefined {
  if (
    !Number.isSafeInteger(outputSlot) ||
    outputSlot < 0 ||
    outputSlot >= width
  ) {
    return;
  }
  const inputSlot = plan.kept?.[outputSlot] ?? outputSlot;
  if (inputSlot < plan.left.columns.length) {
    const column = plan.left.columns[inputSlot];
    return column && { side: 'left', slot: inputSlot, column };
  }
  const slot = inputSlot - plan.left.columns.length;
  const column = plan.right.columns[slot];
  return column && { side: 'right', slot, column };
}

function factorizedLayout(
  plan: JoinExecutionPlan,
  groupingSlots: readonly number[],
  distinctSlot?: number,
): FactorizedLayout | undefined {
  const width = plan.kept?.length ??
    plan.left.columns.length + plan.right.columns.length;
  const slots = groupingSlots.map((outputSlot) => ({
    outputSlot,
    input: locateSlot(plan, width, outputSlot),
  }));
  const distinct = distinctSlot === undefined
    ? undefined : locateSlot(plan, width, distinctSlot);
  if (
    (distinctSlot !== undefined && !distinct) ||
    slots.some(({ input }) => input === undefined)
  ) {
    return;
  }
  const resolved = slots.map(({ outputSlot, input }) => ({
    outputSlot,
    input: requireValue(input, 'Missing factorized aggregate slot'),
  }));
  if (
    [...(distinct ? [distinct] : []),
      ...resolved.map(({ input }) => input)].some(
      ({ column }) => ['variant', 'file'].includes(column.type),
    )
  ) {
    return;
  }
  const leftGrouping = resolved.flatMap(({ input }) =>
    input.side === 'left' ? [input.slot] : [],
  );
  const rightGrouping = resolved.flatMap(({ input }) =>
    input.side === 'right' ? [input.slot] : [],
  );
  return {
    width,
    groupingSlots,
    grouped: resolved,
    distinctSlot,
    distinct,
    leftGrouping,
    rightGrouping,
    leftDistinct: distinct?.side === 'left' ? distinct.slot : undefined,
    rightDistinct: distinct?.side === 'right' ? distinct.slot : undefined,
    leftGroupIndex: new Map(
      leftGrouping.map((slot, index) => [slot, index]),
    ),
    rightGroupIndex: new Map(
      rightGrouping.map((slot, index) => [slot, index]),
    ),
  };
}

function storeDistinct(
  group: FactorizedGroup,
  value: SqlValue,
  memory: MemoryReservation | undefined,
): void {
  if (value === null) {
    return;
  }
  const key = hashKey(value);
  if (group.distinct.has(key)) {
    return;
  }
  memory?.value(key, memoryEstimateBytes.hashEntryKey);
  memory?.value(value, memoryEstimateBytes.hashEntryValue);
  group.distinct.set(key, value);
}

function countRow(group: FactorizedGroup): void {
  group.count = typeof group.count === 'number' &&
      group.count < Number.MAX_SAFE_INTEGER
    ? group.count + 1
    : BigInt(group.count) + 1n;
}

function addSummaryRow(
  groups: FactorizedGroups,
  row: SqlRow,
  keys: readonly number[],
  grouping: readonly number[],
  distinct: number | undefined,
  coercions: readonly (ComparisonCoercion | undefined)[] | undefined,
  groupValues: SqlValue[],
  memory: MemoryReservation | undefined,
  numeric?: SummaryNumeric,
): void {
  const key = joinKey(row, keys, coercions);
  if (key === null) {
    return;
  }
  for (const [index, slot] of grouping.entries()) {
    groupValues[index] = joinValue(row, slot);
  }
  const signature = groupValues.length ? rowKey(groupValues) : '';
  let byKey = groups.get(key);
  if (!byKey) {
    memory?.value(key, memoryEstimateBytes.hashEntryKey);
    byKey = new Map();
    groups.set(key, byKey);
  }
  let group = byKey.get(signature);
  if (!group) {
    memory?.value(signature, memoryEstimateBytes.hashEntryKey);
    memory?.row(groupValues, memoryEstimateBytes.aggregateState);
    group = {
      values: groupValues.slice(),
      distinct: new Map<HashKey, SqlValue>(),
      count: 0,
    };
    byKey.set(signature, group);
  }
  countRow(group);
  if (numeric) {
    const value = numeric.read(row[numeric.slot] ?? null);
    if (!group.numeric) {
      memory?.adjust(memoryEstimateBytes.aggregateState);
      group.numeric = { sum: null, absolute: 0n };
    }
    if (value !== null) {
      group.numeric.sum = (group.numeric.sum ?? 0n) + value;
      group.numeric.absolute += value < 0n ? -value : value;
    }
  }
  if (distinct !== undefined) {
    storeDistinct(group, row[distinct] ?? null, memory);
  }
}

async function summarizeJoinSide(
  relation: Relation,
  keys: readonly number[],
  grouping: readonly number[],
  distinct: number | undefined,
  coercions: readonly (ComparisonCoercion | undefined)[] | undefined,
  memory: MemoryReservation | undefined,
  signal?: AbortSignal,
  numeric?: SummaryNumeric,
): Promise<FactorizedGroups> {
  const groups: FactorizedGroups = new Map();
  const groupValues = new Array<SqlValue>(grouping.length);
  const columns = new Set([
    ...keys,
    ...grouping,
    ...(distinct === undefined ? [] : [distinct]),
    ...(numeric ? [numeric.slot] : []),
  ]);
  let scanned = 0;
  const readColumns = relation.columnBatches;
  if (readColumns) {
    for await (const { rowCount, vectors } of readColumns.call(
      relation,
      signal,
    )) {
      const row = new Array<SqlValue>(relation.columns.length).fill(null);
      for (let index = 0; index < rowCount; index++) {
        if (signal && ++scanned % cooperativeYieldInterval === 0 &&
          cooperativeYieldsEnabled(signal)) {
          await cooperativeYield(signal);
        } else {
          signal?.throwIfAborted();
        }
        for (const slot of columns) {
          row[slot] = requireValue(
            vectors[slot], 'Missing factorized join vector',
          ).get(index);
        }
        addSummaryRow(
          groups, row, keys, grouping, distinct, coercions, groupValues,
          memory, numeric,
        );
      }
    }
  } else {
    for await (const row of relation.rows(signal)) {
      if (signal && ++scanned % cooperativeYieldInterval === 0 &&
        cooperativeYieldsEnabled(signal)) {
        await cooperativeYield(signal);
      } else {
        signal?.throwIfAborted();
      }
      addSummaryRow(
        groups, row, keys, grouping, distinct, coercions, groupValues,
        memory, numeric,
      );
    }
  }
  return groups;
}

function* matchingGroups(
  leftGroups: FactorizedGroups,
  rightGroups: FactorizedGroups,
  signal?: AbortSignal,
): Generator<SummaryPair, void, unknown> {
  for (const [key, byLeft] of leftGroups) {
    const byRight = rightGroups.get(key);
    if (!byRight) {
      continue;
    }
    for (const left of byLeft.values()) {
      for (const right of byRight.values()) {
        recordJoinComparison(signal);
        yield { left, right };
      }
    }
  }
}

function joinedGroupRow(
  layout: FactorizedLayout,
  { left, right }: SummaryPair,
): SqlValue[] {
  const row = new Array<SqlValue>(layout.width).fill(null);
  for (const { outputSlot, input } of layout.grouped) {
    const index = input.side === 'left'
      ? layout.leftGroupIndex.get(input.slot)
      : layout.rightGroupIndex.get(input.slot);
    const values = input.side === 'left' ? left.values : right.values;
    row[outputSlot] = values[requireValue(index, 'Missing group slot')] ?? null;
  }
  return row;
}

async function summarizeBothSides(
  plan: JoinExecutionPlan,
  layout: FactorizedLayout,
  memory: MemoryReservation | undefined,
  signal?: AbortSignal,
  numeric?: SummaryNumeric,
): Promise<{ left: FactorizedGroups; right: FactorizedGroups }> {
  const left = await summarizeJoinSide(
    plan.left,
    plan.leftKeys,
    layout.leftGrouping,
    layout.leftDistinct,
    plan.coercions,
    memory,
    signal,
    numeric?.side === 'left' ? numeric : undefined,
  );
  const right = await summarizeJoinSide(
    plan.right,
    plan.rightKeys,
    layout.rightGrouping,
    layout.rightDistinct,
    plan.coercions,
    memory,
    signal,
    numeric?.side === 'right' ? numeric : undefined,
  );
  return { left, right };
}

function* expandedRows(
  layout: FactorizedLayout,
  { left, right }: SummaryPair,
): Generator<SqlRow, void, unknown> {
  const row = joinedGroupRow(layout, { left, right });
  const distinct = requireValue(layout.distinct, 'Missing distinct slot');
  const distinctSlot = requireValue(layout.distinctSlot,
    'Missing distinct output');
  const values = (distinct.side === 'left' ? left : right).distinct.values();
  const count = BigInt(left.count) * BigInt(right.count);
  let first = true;
  for (const value of values) {
    row[distinctSlot] = value;
    row[layout.width] = first ? count : 0n;
    first = false;
    yield row.slice();
  }
  if (first) {
    row[distinctSlot] = null;
    row[layout.width] = count;
    yield row;
  }
}

export function factorizedAggregateRows(plan: JoinExecutionPlan) {
  if (!factorizedPlan(plan)) {
    return;
  }
  return (
    groupingSlots: readonly number[],
    distinctSlot: number,
    signal?: AbortSignal,
  ): AsyncIterable<SqlRow, unknown, unknown> | undefined => {
    if (joinSpillLimit(signal) !== undefined) {
      return;
    }
    const layout = factorizedLayout(plan, groupingSlots, distinctSlot);
    if (!layout) {
      return;
    }
    return (async function* () {
      const memory = workingMemory(signal)?.reserve('FactorizedAggregateJoin');
      try {
        const summaries = await summarizeBothSides(
          plan, layout, memory, signal,
        );
        let emitted = 0;
        for (const pair of matchingGroups(
          summaries.left, summaries.right, signal,
        )) {
          for (const row of expandedRows(layout, pair)) {
            recordJoinComparison(signal);
            yield row;
            if (signal && ++emitted % cooperativeYieldInterval === 0 &&
              cooperativeYieldsEnabled(signal)) {
              await cooperativeYield(signal);
            }
          }
        }
      } finally {
        memory?.release();
      }
    })();
  };
}

function addDistinctValues(
  result: FactorizedResult,
  source: ReadonlyMap<HashKey, SqlValue>,
  memory: MemoryReservation | undefined,
): void {
  for (const key of source.keys()) {
    addMemoryTrackedSetValue(result.distinct, key, memory);
  }
}

function addResultPair(
  results: Map<HashKey, FactorizedResult>,
  layout: FactorizedLayout,
  pair: SummaryPair,
  memory: MemoryReservation | undefined,
): void {
  const row = joinedGroupRow(layout, pair);
  const groupValues = layout.groupingSlots.map((slot) => row[slot] ?? null);
  const key = groupValues.length ? rowKey(groupValues) : '';
  let result = results.get(key);
  if (!result) {
    memory?.value(key, memoryEstimateBytes.hashEntryKey);
    memory?.row(row, memoryEstimateBytes.aggregateState);
    result = { row, rowCount: 0n, distinct: new Set() };
    results.set(key, result);
  }
  result.rowCount += BigInt(pair.left.count) * BigInt(pair.right.count);
  if (!layout.distinct) {return;}
  const entities = layout.distinct.side === 'left'
    ? pair.left.distinct
    : pair.right.distinct;
  addDistinctValues(result, entities, memory);
}

export function factorizedAggregateGroups(plan: JoinExecutionPlan) {
  if (!factorizedPlan(plan)) {
    return;
  }
  return (
    groupingSlots: readonly number[],
    distinctSlot: number,
    signal?: AbortSignal,
  ): AsyncIterable<FactorizedAggregateGroup, unknown, unknown> | undefined => {
    if (joinSpillLimit(signal) !== undefined) {
      return;
    }
    const layout = factorizedLayout(plan, groupingSlots, distinctSlot);
    if (!layout) {
      return;
    }
    return (async function* () {
      const memory = workingMemory(signal)?.reserve('FactorizedAggregateJoin');
      try {
        const summaries = await summarizeBothSides(
          plan, layout, memory, signal,
        );
        const results = new Map<HashKey, FactorizedResult>();
        let visited = 0;
        for (const pair of matchingGroups(
          summaries.left, summaries.right, signal,
        )) {
          addResultPair(results, layout, pair, memory);
          if (signal && ++visited % cooperativeYieldInterval === 0 &&
            cooperativeYieldsEnabled(signal)) {
            await cooperativeYield(signal);
          }
        }
        if (!layout.groupingSlots.length && !results.size) {
          const row = new Array<SqlValue>(layout.width).fill(null);
          results.set('', { row, rowCount: 0n, distinct: new Set() });
        }
        for (const result of results.values()) {
          signal?.throwIfAborted();
          yield {
            row: result.row,
            rowCount: result.rowCount,
            distinctCount: BigInt(result.distinct.size),
          };
        }
      } finally {
        memory?.release();
      }
    })();
  };
}

/** Count grouped join matches from summaries of each input. */
export function factorizedCountGroups(plan: JoinExecutionPlan) {
  if (!factorizedPlan(plan)) {return;}
  return (
    groupingSlots: readonly number[],
    signal?: AbortSignal,
  ): AsyncIterable<FactorizedAggregateGroup, unknown, unknown> | undefined => {
    if ((joinSpillLimit(signal) !== undefined && !automaticJoinSpill(signal)) ||
      hasJoinBudget(signal) ||
        (signal && hasScanBudget(signal)) || !groupingSlots.length) {return;}
    const layout = factorizedLayout(plan, groupingSlots);
    if (!layout) {return;}
    return (async function* () {
      const memory = workingMemory(signal)?.reserve('FactorizedAggregateJoin');
      try {
        const summaries = await summarizeBothSides(plan,
          layout, memory, signal);
        const results = new Map<HashKey, FactorizedResult>();
        let visited = 0;
        for (const pair of matchingGroups(summaries.left,
          summaries.right, signal)) {
          addResultPair(results, layout, pair, memory);
          if (signal && ++visited % cooperativeYieldInterval === 0 &&
              cooperativeYieldsEnabled(
                signal)) {await cooperativeYield(signal);}
        }
        for (const result of results.values()) {
          signal?.throwIfAborted();
          yield { row: result.row,
            rowCount: result.rowCount, distinctCount: 0n };
        }
      } finally {
        memory?.release();
      }
    })();
  };
}

/** @internal Retry the numeric reduction with an ordinary join. */
export class FactorizedJoinFallback extends Error {}

export function factorizedNumericGroups(plan: JoinExecutionPlan) {
  if (!factorizedPlan(plan)) {return;}
  return (
    groupingSlots: readonly number[], valueSlot: number,
    decimal: { scale: number; maxAbsoluteSum: bigint } | undefined,
    signal?: AbortSignal,
  ): AsyncIterable<FactorizedNumericGroup, unknown, unknown> | undefined => {
    if ((joinSpillLimit(signal) !== undefined && !automaticJoinSpill(signal)) ||
        (signal && hasScanBudget(signal)) ||
        hasJoinBudget(signal) || !groupingSlots.length) {return;}
    const layout = factorizedLayout(plan, groupingSlots);
    const value = layout && locateSlot(plan, layout.width, valueSlot);
    if (!layout || !value) {return;}
    const numeric: SummaryNumeric = {
      side: value.side,
      slot: value.slot,
      read(value) {
        if (value === null) {return null;}
        if (decimal) {
          if (!isDecimal(value) || value.scale > decimal.scale) {
            throw new FactorizedJoinFallback();
          }
          return value.coefficient * 10n ** BigInt(decimal.scale - value.scale);
        }
        if (typeof value !== 'bigint' &&
            (typeof value !== 'number' || !Number.isSafeInteger(value))) {
          throw new FactorizedJoinFallback();
        }
        return exactInteger(value);
      },
    };
    return (async function* () {
      const memory = workingMemory(signal)?.reserve('FactorizedAggregateJoin');
      try {
        const summaries = await summarizeBothSides(plan,
          layout, memory, signal, numeric);
        const results = new Map<string, {
          row: SqlRow; count: bigint; sum: bigint | null; absolute: bigint;
        }>();
        let visited = 0;
        for (const pair of matchingGroups(summaries.left,
          summaries.right, signal)) {
          const row = joinedGroupRow(layout, pair);
          const key = rowKey(groupingSlots.map(slot => row[slot] ?? null));
          let result = results.get(key);
          if (!result) {
            memory?.value(key, memoryEstimateBytes.hashEntryKey);
            memory?.row(row, memoryEstimateBytes.aggregateState);
            result = { row, count: 0n, sum: null, absolute: 0n };
            results.set(key, result);
          }
          const count = BigInt(pair.left.count) * BigInt(pair.right.count);
          result.count += count;
          const side = numeric.side === 'left' ? pair.left : pair.right;
          const other = numeric.side === 'left' ? pair.right : pair.left;
          if (side.numeric?.sum !== null && side.numeric?.sum !== undefined) {
            const copies = BigInt(other.count);
            result.sum = (result.sum ?? 0n) + side.numeric.sum * copies;
            result.absolute += side.numeric.absolute * copies;
            const limit = decimal?.maxAbsoluteSum ?? (1n << 63n) - 1n;
            if (result.absolute > limit) {
              throw new FactorizedJoinFallback();
            }
          }
          if (signal && ++visited % cooperativeYieldInterval === 0 &&
              cooperativeYieldsEnabled(
                signal)) {await cooperativeYield(signal);}
        }
        for (const { row, count, sum } of results.values()) {
          signal?.throwIfAborted();
          yield { row, rowCount: count,
            sum: sum === null ||
              !decimal ? sum : decimalValue(sum, decimal.scale) };
        }
      } finally {
        memory?.release();
      }
    })();
  };
}
