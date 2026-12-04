import { columnAccess } from '../../expression/expression.ts';
import type {
  Evaluate,
  ExpressionContext,
} from '../../expression/expression.ts';
import { groupingBit } from './grouping.ts';
import type { GroupingPlan } from './grouping.ts';
import type { Accumulator } from './aggregate-specification.ts';
import { forEachRow } from '../../query-plan/plan.ts';
import type { RowBatch } from '../../query-plan/plan.ts';
import { requireValue } from '../../shared/require-value.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import { maxCompactGroupKeyColumns } from './aggregate-policy.ts';
import { hashKey, keyPart, rowKey } from '../../values/values.ts';
import type {
  SqlRow,
  SqlType,
  SqlValue,
} from '../../values/values.ts';
import { workingMemory } from '../../runtime/working-memory.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';
import {
  cooperativeYield,
  cooperativeYieldInterval,
  cooperativeYieldsEnabled,
} from '../../runtime/cooperative.ts';

export interface Group {
  readonly row: SqlRow;
  readonly accumulators: Accumulator[];
}

interface GroupingLevel {
  readonly mask: bigint;
  readonly members: ReadonlySet<number>;
  readonly positions: readonly number[];
  readonly omittedColumns: readonly number[];
  readonly groups: Map<string, Group & { readonly keys: SqlRow }>;
}

export interface GroupOperations {
  readonly initial: (row: SqlRow) => Group;
  readonly empty: () => Group;
  readonly result: (group: Group) => SqlRow;
  readonly accumulate: (
    group: Group, row: SqlRow, memory?: MemoryReservation,
  ) => void;
}

function reserveGroup(
  memory: MemoryReservation | undefined,
  group: Group,
  key: SqlValue,
  keys?: SqlRow,
): void {
  if (!memory) {
    return;
  }
  memory.row(
    group.row,
    memoryEstimateBytes.aggregateGroupRow +
      group.accumulators.length * memoryEstimateBytes.aggregateState,
  );
  memory.value(key, memoryEstimateBytes.hashEntryKey);
  if (keys) {
    memory.row(keys, 0);
  }
}

function prepareLevels(
  sets: NonNullable<GroupingPlan['sets']>,
  sourceSlots: readonly (number | undefined)[],
  visibleKeyCount: number,
  signal?: AbortSignal,
  memory?: MemoryReservation,
): GroupingLevel[] {
  const width = visibleKeyCount;
  const all = (1n << BigInt(width)) - 1n;
  const levels: GroupingLevel[] = [];
  for (const mask of sets.masks()) {
    signal?.throwIfAborted();
    memory?.adjust(
      memoryEstimateBytes.aggregateBase +
        memoryEstimateBytes.aggregateColumn * sourceSlots.length,
    );
    const positions: number[] = [];
    const omittedColumns: number[] = [];
    for (const [index, slot] of sourceSlots.entries()) {
      if (
        index >= width || (mask & groupingBit(width, index)) !== 0n
      ) {
        positions.push(index);
      } else if (slot !== undefined) {
        omittedColumns.push(slot);
      }
    }
    levels.push({
      positions,
      members: new Set(positions),
      omittedColumns,
      mask: all ^ mask,
      groups: new Map<string, Group & { readonly keys: SqlRow }>(),
    });
  }
  return levels;
}

function groupingKey(positions: readonly number[], values: SqlRow): string {
  const [first, second] = positions;
  if (first === undefined) {
    return '';
  }
  if (second === undefined) {
    return keyPart(requireValue(values[first], 'Missing grouping value'));
  }
  return rowKey(positions.map((index) =>
    requireValue(values[index], 'Missing grouping value')));
}

function groupingRow(row: SqlRow, omitted: readonly number[]): SqlRow {
  if (!omitted.length) {
    return row;
  }
  const fields = [...row];
  for (const index of omitted) {
    fields[index] = null;
  }
  return fields;
}

export async function* executeGroupingSets(
  grouping: GroupingPlan,
  sets: NonNullable<GroupingPlan['sets']>,
  keys: readonly Evaluate[],
  context: ExpressionContext,
  { initial, result, accumulate }: GroupOperations,
  input: AsyncIterable<SqlRow, unknown, unknown>,
  signal?: AbortSignal,
): AsyncGenerator<SqlRow, void, unknown> {
  const sourceSlots = grouping.keys.map((expr) => {
    if (expr.type !== 'ref') {
      return undefined;
    }
    const { index, path } = columnAccess(context.columns, expr);
    return path.length ? undefined : index;
  });
  const memory = workingMemory(signal)?.reserve('Aggregate');
  try {
    let levels: GroupingLevel[] = [];
    let count = 0;
    for await (const row of input) {
      if (signal && ++count % cooperativeYieldInterval === 0) {
        if (cooperativeYieldsEnabled(signal)) {
          await cooperativeYield(signal);
        }
      } else {
        signal?.throwIfAborted();
      }
      if (!levels.length) {
        levels = prepareLevels(
          sets, sourceSlots, grouping.visibleKeyCount, signal, memory,
        );
      }
      const values = keys.map((evaluate) => evaluate(row));
      for (const level of levels) {
        const key = groupingKey(level.positions, values);
        let group = level.groups.get(key);
        if (!group) {
          group = {
            ...initial(groupingRow(row, level.omittedColumns)),
            keys: values.map((value, index) =>
              level.members.has(index) ? value : null,
            ),
          };
          reserveGroup(memory, group, key, group.keys);
          level.groups.set(key, group);
        }
        accumulate(group, row, memory);
      }
    }
    for (const level of levels) {
      for (const group of level.groups.values()) {
        signal?.throwIfAborted();
        yield [...result(group), ...group.keys, level.mask];
      }
    }
  } finally {
    memory?.release();
  }
}

export async function* executeRowAggregates(
  keys: readonly Evaluate[],
  { empty, initial, result, accumulate }: GroupOperations,
  input: AsyncIterable<SqlRow, unknown, unknown>,
  signal?: AbortSignal,
  batches?: AsyncIterable<RowBatch, unknown, unknown>,
  keyTypes?: readonly SqlType[],
): AsyncGenerator<SqlRow, void, unknown> {
  const groups = new Map<SqlValue, Group>();
  const pairs =
    keys.length === maxCompactGroupKeyColumns
      ? new Map<SqlValue, Map<SqlValue, Group>>()
      : undefined;
  const pairedOrder: Group[] = [];
  const multiple =
    keys.length > maxCompactGroupKeyColumns
      ? new Array<SqlValue>(keys.length)
      : undefined;
  const single = keys.length === 1;
  const ungrouped = !keys.length ? empty() : undefined;
  const memory = workingMemory(signal)?.reserve('Aggregate');
  const [first, second] = keys;
  const pairKeys = pairs && {
    index: pairs,
    leading: requireValue(first, 'Missing first grouping key'),
    trailing: requireValue(second, 'Missing second grouping key'),
    leadingString: keyTypes?.[0] === 'string',
    trailingString: keyTypes?.[1] === 'string',
  };
  const singleKey = single
    ? requireValue(first, 'Missing grouping key')
    : undefined;
  const singleString = keyTypes?.[0] === 'string';
  let previousValue: SqlValue;
  let previousGroup: Group | undefined;
  const add = (row: SqlRow) => {
    signal?.throwIfAborted();
    if (ungrouped) {
      accumulate(ungrouped, row, memory);
      return;
    }
    let index = groups;
    let key: SqlValue;
    if (pairKeys) {
      const leadingValue = pairKeys.leading(row);
      const value = pairKeys.leadingString
        ? leadingValue
        : hashKey(leadingValue);
      const level = pairKeys.index.get(value);
      if (level) {
        index = level;
      } else {
        memory?.value(value, memoryEstimateBytes.aggregateValue);
        pairKeys.index.set(value, (index = new Map<SqlValue, Group>()));
      }
      const trailingValue = pairKeys.trailing(row);
      key = pairKeys.trailingString
        ? trailingValue
        : hashKey(trailingValue);
    } else if (multiple) {
      let repeated = previousGroup !== undefined;
      let slot = 0;
      for (const evaluate of keys) {
        const value = evaluate(row);
        repeated &&= value === multiple[slot];
        multiple[slot++] = value;
      }
      if (repeated && previousGroup) {
        accumulate(previousGroup, row, memory);
        return;
      }
      key = rowKey(multiple);
    } else {
      const evaluate = requireValue(singleKey, 'Missing grouping key');
      const value = evaluate(row);
      if (previousGroup && previousValue === value) {
        accumulate(previousGroup, row, memory);
        return;
      }
      previousValue = value;
      key = singleString ? value : hashKey(value);
    }
    let group = index.get(key);
    if (!group) {
      group = initial(row);
      reserveGroup(memory, group, key);
      index.set(key, group);
      if (pairKeys) {
        pairedOrder.push(group);
      }
    }
    if (single || multiple) {
      previousGroup = group;
    }
    accumulate(group, row, memory);
  };
  try {
    if (ungrouped) {
      reserveGroup(memory, ungrouped, '');
      groups.set('', ungrouped);
    }
    await forEachRow(() => input, batches, add, signal);
    for (const group of pairKeys ? pairedOrder : groups.values()) {
      signal?.throwIfAborted();
      yield result(group);
    }
  } finally {
    memory?.release();
  }
}
