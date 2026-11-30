import {
  columnAccess,
  type Evaluate,
  type ExpressionContext,
  type ScopeColumn,
} from '../../expression/expression.ts';
import type { ColumnBatch, ColumnVector } from '../../table-source/source.ts';
import type { Expr } from '../../parser/ast.ts';
import { hashKey, rowKey } from '../../values/values.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';
import type { ExactCoefficient } from './column-aggregate-coefficient.ts';
import { requireValue } from '../../shared/require-value.ts';
import {
  defaultStringDistinctEstimate,
  maxCompactGroupKeyColumns,
} from './aggregate-policy.ts';
import {
  cooperativeYield, cooperativeYieldInterval,
} from '../../runtime/cooperative.ts';

export interface ColumnGroup {
  example: SqlRow;
  readonly totals: (bigint | null)[];
  readonly small: Float64Array;
  readonly counts: bigint[];
  rows: ExactCoefficient;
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

export function groupColumnBatches<Group extends object>(
  indices: readonly number[],
  columns: readonly ScopeColumn[],
  create: (example: SqlRow) => Group,
  add: (group: Group, vectors: readonly ColumnVector[], row: number) => void,
  addBatchRows?: (group: Group, rows: number) => void,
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
    input: AsyncIterable<ColumnBatch, unknown, unknown>,
    signal?: AbortSignal,
    maximumGroups = Infinity,
  ): Promise<Group[] | undefined> => {
    const groups: Group[] = [];
    const byKey = new Map<SqlValue, Group>();
    const pairs = new Map<SqlValue, Map<SqlValue, Group>>();
    const ungrouped = indices.length
      ? undefined
      : create(columns.map(() => null));
    if (ungrouped) {
      groups.push(ungrouped);
    }
    let processed = 0;
    const indexFor = (leadingKey: KeyReader | undefined, row: number) => {
      if (!leadingKey) {
        return byKey;
      }
      const key = leadingKey(row);
      const existing = pairs.get(key);
      if (existing) {
        return existing;
      }
      const pair = new Map<SqlValue, Group>();
      pairs.set(key, pair);
      return pair;
    };
    for await (const { rowCount, vectors } of input) {
      if (rowCount === 0) {
        continue;
      }
      if (ungrouped) {
        addBatchRows?.(ungrouped, rowCount);
      }
      const readKey = groupKey(vectors);
      const readLeadingKey = leadingKey?.(vectors);
      for (let row = 0; row < rowCount; row++) {
        if (signal && ++processed % cooperativeYieldInterval === 0) {
          await cooperativeYield(signal);
        } else {
          signal?.throwIfAborted();
        }
        if (ungrouped) {
          add(ungrouped, vectors, row);
          continue;
        }
        const index = indexFor(readLeadingKey, row);
        const key = readKey(row);
        let group = index.get(key);
        if (!group) {
          group = create(vectors.map((vector) => vector.get(row)));
          index.set(key, group);
          groups.push(group);
          if (groups.length > maximumGroups) {
            return;
          }
        }
        add(group, vectors, row);
      }
    }
    return groups;
  };
}

export function groupExpressionColumnBatches<Group extends object>(
  keys: readonly Evaluate[],
  columns: readonly ScopeColumn[],
  create: (example: SqlRow) => Group,
  add: (group: Group, vectors: readonly ColumnVector[], row: number) => void,
) {
  return async (
    input: AsyncIterable<ColumnBatch, unknown, unknown>,
    signal?: AbortSignal,
  ): Promise<Group[]> => {
    const groups: Group[] = [];
    const byKey = new Map<string, Group>();
    const example = new Array<SqlValue>(columns.length).fill(null);
    let processed = 0;
    for await (const { rowCount, vectors } of input) {
      for (let row = 0; row < rowCount; row++) {
        if (signal && ++processed % cooperativeYieldInterval === 0) {
          await cooperativeYield(signal);
        } else {
          signal?.throwIfAborted();
        }
        for (let column = 0; column < columns.length; column++) {
          example[column] = requireValue(
            vectors[column], 'Missing aggregate column vector',
          ).get(row);
        }
        const key = rowKey(keys.map((evaluate) => evaluate(example)));
        let group = byKey.get(key);
        if (!group) {
          group = create(example.slice());
          byKey.set(key, group);
          groups.push(group);
        }
        add(group, vectors, row);
      }
    }
    return groups;
  };
}
