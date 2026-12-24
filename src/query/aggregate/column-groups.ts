import { createColumnGrouping } from 'spark-typescript/execution';
import {
  columnAccess,
  type ExpressionContext,
  type ScopeColumn,
} from '../../expression/expression.ts';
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
} from './aggregate-policy.ts';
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

export const { groupColumnBatches, groupExpressionColumnBatches } =
  createColumnGrouping<SqlValue, ScopeColumn, SqlType>({
    hashKey, rowKey, requireValue, reserveGroup, estimatedDistinct,
    directColumn: (column) => column.type === 'string',
    directType: (type) => type === 'string',
    bigintType: (type) => type === 'bigint',
    nullValue: null,
    emptyKey: '',
  });
