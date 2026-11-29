import type { Expr } from '../../parser/ast.ts';
import { columnIndex } from '../../expression/expression.ts';
import type { ScopeColumn } from '../../expression/expression.ts';
import type { Relation, RuntimeFilter } from '../../query-plan/plan.ts';
import {
  hashKey, pairHashKey, promoteValue, rowKey,
} from '../../values/values.ts';
import type {
  ComparisonCoercion,
  HashKey,
  SqlRow,
} from '../../values/values.ts';
import { usesOnly } from './join-predicates.ts';
import { requireValue } from '../../shared/require-value.ts';

export function joinColumn(columns: readonly ScopeColumn[], slot: number) {
  return requireValue(columns[slot], 'Missing join column');
}

export function joinValue(row: SqlRow, slot: number) {
  return requireValue(row[slot], 'Missing join value');
}

type JoinInput = Pick<Relation, 'columns' | 'estimatedRows'>;

export function keysFor(
  left: JoinInput,
  right: JoinInput,
  tests: readonly Expr[],
): [number, number][] {
  const keys: [number, number][] = [];
  for (const test of tests) {
    if (
      test.type !== 'binary' ||
      test.op !== '=' ||
      test.left.type !== 'ref' ||
      test.right.type !== 'ref'
    ) {
      continue;
    }
    const a = test.left;
    const b = test.right;
    const aLeft = usesOnly(a, left.columns);
    const aRight = usesOnly(a, right.columns);
    const bLeft = usesOnly(b, left.columns);
    const bRight = usesOnly(b, right.columns);
    if (aLeft && bRight && !aRight && !bLeft) {
      const l = columnIndex(left.columns, a);
      const r = columnIndex(right.columns, b);
      if (
        joinColumn(left.columns, l).type !== 'unknown' &&
        joinColumn(right.columns, r).type !== 'unknown'
      ) {
        keys.push([l, r]);
      }
    } else if (aRight && bLeft && !aLeft && !bRight) {
      const l = columnIndex(left.columns, b);
      const r = columnIndex(right.columns, a);
      if (
        joinColumn(left.columns, l).type !== 'unknown' &&
        joinColumn(right.columns, r).type !== 'unknown'
      ) {
        keys.push([l, r]);
      }
    }
  }
  return keys;
}

export function joinKey(
  row: SqlRow,
  columns: readonly number[],
  coercions?: readonly (ComparisonCoercion | undefined)[],
): HashKey | null {
  const [first, second] = columns;
  if (first !== undefined && columns.length === 1) {
    const value = joinValue(row, first);
    const type = coercions?.[0];
    return value === null
      ? null
      : hashKey(type ? promoteValue(value, type) : value);
  }
  if (
    first !== undefined &&
    second !== undefined &&
    columns.length === 2 &&
    !coercions
  ) {
    const left = joinValue(row, first),
      right = joinValue(row, second);
    return left === null || right === null ? null : pairHashKey(left, right);
  }
  const values = columns.map((column, index) => {
    const value = joinValue(row, column);
    const type = coercions?.[index];
    return type ? promoteValue(value, type) : value;
  });
  return values.includes(null) ? null : rowKey(values);
}

export function rowsFor(relation: Pick<JoinInput, 'estimatedRows'>): number {
  return relation.estimatedRows ?? 100_000;
}

export function joinKeyGroups(
  left: ScopeColumn,
  right: ScopeColumn,
  leftRows: number,
  rightRows: number,
): number {
  return Math.max(
    Math.min(leftRows, left.distinctValues ?? leftRows),
    Math.min(rightRows, right.distinctValues ?? rightRows),
  );
}

export function estimateJoin(
  left: JoinInput,
  right: JoinInput,
  keys: readonly [number, number][],
): number {
  const leftRows = rowsFor(left);
  const rightRows = rowsFor(right);
  let groups = 1;
  for (const [a, b] of keys) {
    groups = Math.max(
      groups,
      joinKeyGroups(
        joinColumn(left.columns, a),
        joinColumn(right.columns, b),
        leftRows,
        rightRows,
      ),
    );
  }
  return (leftRows * rightRows) / groups;
}

function distinctKeys(probe: Relation, position: number): number {
  return joinColumn(probe.columns, position).distinctValues ?? rowsFor(probe);
}

export const standardRuntimeFilterKeyCap = 262_144;

export function filterKeyLimit(probe: Relation, position: number): number {
  const distinct = distinctKeys(probe, position);
  const narrowScan =
    probe.plan.operator === 'Scan' && probe.columns.length <= 2;
  return narrowScan
    ? Math.min(400_000, distinct / 3)
    : Math.max(
        Math.min(standardRuntimeFilterKeyCap, distinct / 6),
        Math.min(32_768, distinct / 3),
      );
}

export function filterForKeys(
  probe: Relation,
  position: number,
  keys: ReadonlyMap<HashKey, unknown> | ReadonlySet<HashKey>,
): RuntimeFilter | undefined {
  const column = joinColumn(probe.columns, position);
  if (column.type !== 'integer' && column.type !== 'bigint') {
    return;
  }
  if (!keys.size || keys.size > filterKeyLimit(probe, position)) {
    return;
  }
  const values: (number | bigint)[] = [];
  for (const key of keys.keys()) {
    if (
      typeof key === 'string' ||
      (column.type === 'integer' &&
        (typeof key !== 'number' || key < -2147483648 || key > 2147483647))
    ) {
      return;
    }
    if (typeof key === 'bigint' && (key < -(1n << 63n) || key >= 1n << 63n)) {
      return;
    }
    values.push(key);
  }
  return { column: position, values };
}
