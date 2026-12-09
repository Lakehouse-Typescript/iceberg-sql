import {
  columnAccess,
  type Evaluate,
  type ExpressionContext,
  type ScopeColumn,
} from '../../expression/expression.ts';
import type {
  ColumnVector, SqlColumnBatch,
} from '../../table-source/source.ts';
import type { Expr } from '../../parser/ast.ts';
import { hashKey, rowKey } from '../../values/values.ts';
import type {
  SqlRow,
  SqlType,
  SqlValue,
} from '../../values/values.ts';
import type { ExactCoefficient } from './column-aggregate-coefficient.ts';
import { requireValue } from '../../shared/require-value.ts';
import {
  defaultStringDistinctEstimate,
  maxCompactGroupKeyColumns,
} from './aggregate-policy.ts';
import {
  cooperativeYield,
  cooperativeYieldInterval,
  cooperativeYieldsEnabled,
} from '../../runtime/cooperative.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';

interface AccumulatorGroup {
  readonly accumulators: readonly unknown[];
}

interface CompactGroup {
  readonly totals: readonly unknown[];
  readonly small: Float64Array;
  readonly counts: readonly unknown[];
}

function hasAccumulators(group: object): group is AccumulatorGroup {
  return 'accumulators' in group && Array.isArray(group.accumulators);
}

function hasCompactState(group: object): group is CompactGroup {
  return 'totals' in group && Array.isArray(group.totals) &&
    'small' in group && group.small instanceof Float64Array &&
    'counts' in group && Array.isArray(group.counts);
}

function isSqlRow(value: unknown): value is SqlRow {
  return Array.isArray(value);
}

function groupExample(group: object): SqlRow {
  if ('example' in group && isSqlRow(group.example)) {
    return group.example;
  }
  if ('row' in group && isSqlRow(group.row)) {
    return group.row;
  }
  return [];
}

function groupStateBytes(group: object): number {
  if (hasAccumulators(group)) {
    return Math.max(1, group.accumulators.length) *
      memoryEstimateBytes.aggregateState;
  }
  if (hasCompactState(group)) {
    return memoryEstimateBytes.aggregateState +
      group.totals.length * 8 + group.small.byteLength +
      group.counts.length * 16;
  }
  return memoryEstimateBytes.aggregateState;
}

function reserveGroup(
  memory: MemoryReservation | undefined,
  group: object,
  key: SqlValue,
): void {
  memory?.row(
    groupExample(group),
    memoryEstimateBytes.aggregateGroupRow + groupStateBytes(group),
  );
  memory?.value(key, memoryEstimateBytes.hashEntryKey);
}

export interface ColumnGroup {
  example: SqlRow;
  readonly totals: (bigint | null)[];
  readonly small: Float64Array;
  readonly counts: bigint[];
  rows: ExactCoefficient;
}

type ExpressionGroupIndex<Group extends object> =
  Map<SqlValue, Group | ExpressionGroupIndex<Group>>;

function expressionKey(value: SqlValue, type: SqlType | undefined): SqlValue {
  return type === 'string' ? value : hashKey(value);
}

function expressionGroupIndex<Group extends object>(
  index: ExpressionGroupIndex<Group>,
  key: SqlValue,
  memory?: MemoryReservation,
): ExpressionGroupIndex<Group> {
  const entry = index.get(key);
  if (entry instanceof Map) {
    return entry;
  }
  const next: ExpressionGroupIndex<Group> = new Map();
  memory?.value(key, memoryEstimateBytes.hashEntryKey);
  memory?.adjust(memoryEstimateBytes.container);
  index.set(key, next);
  return next;
}

function expressionLeafGroup<Group extends object>(
  index: ExpressionGroupIndex<Group>,
  key: SqlValue,
  example: SqlRow,
  create: (example: SqlRow) => Group,
  groups: Group[],
  memory?: MemoryReservation,
): Group {
  const entry = index.get(key);
  if (entry && !(entry instanceof Map)) {
    return entry;
  }
  const group = create(example.slice());
  reserveGroup(memory, group, key);
  index.set(key, group);
  groups.push(group);
  return group;
}

function expressionGroupAt<Group extends object>(
  root: ExpressionGroupIndex<Group>,
  values: readonly SqlValue[],
  keyTypes: readonly SqlType[] | undefined,
  example: SqlRow,
  create: (example: SqlRow) => Group,
  groups: Group[],
  memory?: MemoryReservation,
): Group {
  let index = root;
  for (let position = 0; position < values.length - 1; position++) {
    const value = requireValue(values[position], 'Missing aggregate group key');
    index = expressionGroupIndex(
      index,
      expressionKey(value, keyTypes?.[position]),
      memory,
    );
  }
  const position = values.length - 1;
  const value = requireValue(values[position], 'Missing aggregate group key');
  return expressionLeafGroup(
    index,
    expressionKey(value, keyTypes?.[position]),
    example,
    create,
    groups,
    memory,
  );
}

export function groupingColumnSlots(
  keys: readonly Expr[],
  context: ExpressionContext,
): number[] | undefined {
  const indices: number[] = [];
  for (const key of keys) {
    if (key.type !== 'ref' || context.computed?.has(key)) {
      return;
    }
    const { index, path } = columnAccess(context.columns, key);
    if (path.length) {
      return;
    }
    indices.push(index);
  }
  return indices;
}

export function estimatedDistinct(column: ScopeColumn): number {
  return column.distinctValues ??
    (column.type === 'string' ? defaultStringDistinctEstimate : Infinity);
}

type KeyReader = (row: number) => SqlValue;
type BindKey = (vectors: readonly ColumnVector[]) => KeyReader;
type BoundAddRow<Group extends object> = (group: Group, row: number) => void;
type BindAddRows<Group extends object> = (
  vectors: readonly ColumnVector[],
) => BoundAddRow<Group>;
type BoundAddBatch<Group extends object> = (
  group: Group,
  rowCount: number,
) => void;
type BindAddBatches<Group extends object> = (
  vectors: readonly ColumnVector[],
) => BoundAddBatch<Group>;

function keyReader(
  index: number,
  columns: readonly ScopeColumn[],
): BindKey {
  const column = requireValue(columns[index], 'Missing grouping column');
  return (vectors) => {
    const vector = requireValue(vectors[index], 'Missing grouping vector');
    return column.type === 'string'
      ? (row) => vector.get(row)
      : (row) => hashKey(vector.get(row));
  };
}

function groupKeyReader(
  indices: readonly number[],
  columns: readonly ScopeColumn[],
): BindKey {
  if (indices.length <= maxCompactGroupKeyColumns) {
    const last = indices.at(-1);
    return last === undefined ? () => () => '' : keyReader(last, columns);
  }
  return (vectors) => {
    const keys = indices.map((index) =>
      requireValue(vectors[index], 'Missing grouping vector'),
    );
    return (row) => rowKey(keys.map((vector) => vector.get(row)));
  };
}

function groupIndex<Group extends object>(
  leadingKey: KeyReader | undefined,
  row: number,
  byKey: Map<SqlValue, Group>,
  pairs: Map<SqlValue, Map<SqlValue, Group>>,
  memory?: MemoryReservation,
): Map<SqlValue, Group> {
  if (!leadingKey) {
    return byKey;
  }
  const key = leadingKey(row);
  let pair = pairs.get(key);
  if (!pair) {
    pair = new Map();
    memory?.value(key, memoryEstimateBytes.hashEntryKey);
    memory?.adjust(memoryEstimateBytes.container);
    pairs.set(key, pair);
  }
  return pair;
}

function addUngroupedGroup<Group extends object>(
  columns: readonly ScopeColumn[],
  create: (example: SqlRow) => Group,
  memory: MemoryReservation | undefined,
  groups: Group[],
): Group {
  const group = create(columns.map(() => null));
  reserveGroup(memory, group, '');
  groups.push(group);
  return group;
}

export function groupColumnBatches<Group extends object>(
  indices: readonly number[],
  columns: readonly ScopeColumn[],
  create: (example: SqlRow) => Group,
  add: (
    group: Group,
    vectors: readonly ColumnVector[],
    row: number,
    memory?: MemoryReservation,
  ) => void,
  addBatchRows?: (group: Group, rows: number) => void,
  bindBatch?: BindAddRows<Group>,
  bindUngroupedBatch?: BindAddBatches<Group>,
) {
  const [first, second] = indices;
  let leadingIndex: number | undefined;
  if (
    first !== undefined &&
    second !== undefined &&
    indices.length === maxCompactGroupKeyColumns
  ) {
    const left = requireValue(columns[first], 'Missing first group column');
    const right = requireValue(
      columns[second],
      'Missing second group column',
    );
    if (estimatedDistinct(left) > estimatedDistinct(right)) {
      indices = [second, first];
      leadingIndex = second;
    } else {
      leadingIndex = first;
    }
  }
  const groupKey = groupKeyReader(indices, columns);
  const leadingKey =
    leadingIndex === undefined ? undefined : keyReader(leadingIndex, columns);
  return async (
    input: AsyncIterable<SqlColumnBatch, unknown, unknown>,
    signal?: AbortSignal,
    maximumGroups = Infinity,
    memory?: MemoryReservation,
  ): Promise<Group[] | undefined> => {
    const groups: Group[] = [];
    const byKey = new Map<SqlValue, Group>();
    const pairs = new Map<SqlValue, Map<SqlValue, Group>>();
    const ungrouped = indices.length
      ? undefined
      : addUngroupedGroup(columns, create, memory, groups);
    let processed = 0;
    for await (const { rowCount, vectors } of input) {
      if (rowCount === 0) {
        continue;
      }
      if (ungrouped) {
        addBatchRows?.(ungrouped, rowCount);
      }
      const readKey = groupKey(vectors);
      const readLeadingKey = leadingKey?.(vectors);
      const addBatch = !signal && ungrouped
        ? bindUngroupedBatch?.(vectors)
        : undefined;
      if (ungrouped && addBatch) {
        addBatch(ungrouped, rowCount);
        continue;
      }
      const boundAddRow = bindBatch?.(vectors);
      const addToGroup = (row: number): boolean => {
        if (ungrouped) {
          if (boundAddRow) {
            boundAddRow(ungrouped, row);
          } else {
            add(ungrouped, vectors, row, memory);
          }
          return true;
        }
        const index = groupIndex(readLeadingKey, row, byKey, pairs, memory);
        const key = readKey(row);
        let group = index.get(key);
        if (!group) {
          if (groups.length >= maximumGroups) {
            return false;
          }
          const example = vectors.map((vector) => vector.get(row));
          group = create(example);
          reserveGroup(memory, group, key);
          index.set(key, group);
          groups.push(group);
        }
        if (boundAddRow) {
          boundAddRow(group, row);
        } else {
          add(group, vectors, row, memory);
        }
        return true;
      };
      if (!signal) {
        for (let row = 0; row < rowCount; row++) {
          if (!addToGroup(row)) {
            return;
          }
        }
        continue;
      }
      for (let row = 0; row < rowCount; row++) {
        if (++processed % cooperativeYieldInterval === 0 &&
          cooperativeYieldsEnabled(signal)) {
          await cooperativeYield(signal);
        } else {
          signal.throwIfAborted();
        }
        if (!addToGroup(row)) {
          return;
        }
      }
    }
    return groups;
  };
}

export function groupExpressionColumnBatches<Group extends object>(
  keys: readonly Evaluate[],
  columns: readonly ScopeColumn[],
  create: (example: SqlRow) => Group,
  add: (
    group: Group,
    vectors: readonly ColumnVector[],
    row: number,
    memory?: MemoryReservation,
  ) => void,
  keySlots?: readonly number[] | undefined,
  keyTypes?: readonly SqlType[],
) {
  return async (
    input: AsyncIterable<SqlColumnBatch, unknown, unknown>,
    signal?: AbortSignal,
    memory?: MemoryReservation,
  ): Promise<Group[]> => {
    const groups: Group[] = [];
    const byKey: ExpressionGroupIndex<Group> = new Map();
    const example = new Array<SqlValue>(columns.length).fill(null);
    const readSlots = keySlots ?? columns.map((_column, index) => index);
    let processed = 0;
    for await (const { rowCount, vectors } of input) {
      for (let row = 0; row < rowCount; row++) {
        if (signal && ++processed % cooperativeYieldInterval === 0 &&
          cooperativeYieldsEnabled(signal)) {
          await cooperativeYield(signal);
        } else {
          signal?.throwIfAborted();
        }
        for (const column of readSlots) {
          example[column] = requireValue(
            vectors[column], 'Missing aggregate column vector',
          ).get(row);
        }
        const values = keys.map((evaluate) => evaluate(example));
        let group: Group | undefined;
        if (values.length) {
          group = expressionGroupAt(
            byKey,
            values,
            keyTypes,
            example,
            create,
            groups,
            memory,
          );
        } else if (!groups.length) {
          group = create(example.slice());
          reserveGroup(memory, group, '');
          groups.push(group);
        } else {
          group = groups[0];
        }
        add(
          requireValue(group, 'Missing expression aggregate group'),
          vectors,
          row,
          memory,
        );
      }
    }
    return groups;
  };
}
