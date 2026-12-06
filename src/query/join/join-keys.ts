import type { Expr } from '../../parser/ast.ts';
import { columnIndex } from '../../expression/expression.ts';
import type { Evaluate, ScopeColumn } from '../../expression/expression.ts';
import type { Relation, RuntimeFilter } from '../../query-plan/plan.ts';
import {
  defaultEstimatedJoinRows,
  maxNarrowScanKeyColumns,
  narrowScanKeyDivisor,
  narrowScanRuntimeFilterKeyCap,
  smallIndexKeyCap,
  smallIndexKeyDivisor,
  standardFilterKeyDivisor,
  standardRuntimeFilterKeyCap,
} from './join-policy.ts';
import {
  maximumSigned32, minimumSigned32, minimumSigned64, signed64Limit,
} from '../../values/constants.ts';
import {
  hashKey, pairHashKey, promoteValue, rowKey,
} from '../../values/values.ts';
import type {
  ComparisonCoercion,
  HashKey,
  SqlRow,
} from '../../values/values.ts';
import { references, usesOnly } from './join-predicates.ts';
import { requireValue } from '../../shared/require-value.ts';

export function joinColumn(columns: readonly ScopeColumn[], slot: number) {
  return requireValue(columns[slot], 'Missing join column');
}

export function joinValue(row: SqlRow, slot: number) {
  return requireValue(row[slot], 'Missing join value');
}

type JoinInput = Pick<Relation, 'columns' | 'estimatedRows'>;

export interface JoinKeyExpressions {
  readonly left: Expr;
  readonly right: Expr;
  readonly nullsMatch?: boolean | undefined;
}

export function keyExpressionsFor(
  left: JoinInput,
  right: JoinInput,
  tests: readonly Expr[],
): JoinKeyExpressions[] {
  const keys: JoinKeyExpressions[] = [];
  for (const test of tests) {
    if (
      test.type !== 'binary' ||
      (test.op !== '=' && test.op !== 'IS NOT DISTINCT FROM')
    ) {
      continue;
    }
    const candidates: readonly (readonly [Expr, Expr])[] = [
      [test.left, test.right],
      [test.right, test.left],
    ];
    for (const [first, second] of candidates) {
      const firstReferences = references(first);
      const secondReferences = references(second);
      if (
        !Number.isFinite(firstReferences) ||
        !Number.isFinite(secondReferences) ||
        firstReferences === 0 ||
        secondReferences === 0
      ) {
        continue;
      }
      const firstUsesLeft = usesOnly(first, left.columns);
      const firstUsesRight = usesOnly(first, right.columns);
      const secondUsesLeft = usesOnly(second, left.columns);
      const secondUsesRight = usesOnly(second, right.columns);
      if (
        firstUsesLeft && !firstUsesRight &&
        secondUsesRight && !secondUsesLeft
      ) {
        keys.push({
          left: first,
          right: second,
          ...(test.op === 'IS NOT DISTINCT FROM' && { nullsMatch: true }),
        });
        break;
      }
    }
  }
  return keys;
}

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
    const firstExpression = test.left;
    const secondExpression = test.right;
    const firstUsesLeftColumns = usesOnly(firstExpression, left.columns);
    const firstUsesRightColumns = usesOnly(firstExpression, right.columns);
    const secondUsesLeftColumns = usesOnly(secondExpression, left.columns);
    const secondUsesRightColumns = usesOnly(secondExpression, right.columns);
    if (
      firstUsesLeftColumns &&
      secondUsesRightColumns &&
      !firstUsesRightColumns &&
      !secondUsesLeftColumns
    ) {
      const leftColumnIndex = columnIndex(left.columns, firstExpression);
      const rightColumnIndex = columnIndex(right.columns, secondExpression);
      if (
        joinColumn(left.columns, leftColumnIndex).type !== 'unknown' &&
        joinColumn(right.columns, rightColumnIndex).type !== 'unknown'
      ) {
        keys.push([leftColumnIndex, rightColumnIndex]);
      }
    } else if (
      firstUsesRightColumns &&
      secondUsesLeftColumns &&
      !firstUsesLeftColumns &&
      !secondUsesRightColumns
    ) {
      const leftColumnIndex = columnIndex(left.columns, secondExpression);
      const rightColumnIndex = columnIndex(right.columns, firstExpression);
      if (
        joinColumn(left.columns, leftColumnIndex).type !== 'unknown' &&
        joinColumn(right.columns, rightColumnIndex).type !== 'unknown'
      ) {
        keys.push([leftColumnIndex, rightColumnIndex]);
      }
    }
  }
  return keys;
}

export function joinKey(
  row: SqlRow,
  columns: readonly number[],
  coercions?: readonly (ComparisonCoercion | undefined)[],
  nullsMatch?: readonly boolean[],
): HashKey | null {
  const [first, second] = columns;
  if (first !== undefined && columns.length === 1) {
    const value = joinValue(row, first);
    const type = coercions?.[0];
    return value === null && !nullsMatch?.[0]
      ? null
      : hashKey(value === null || !type ? value : promoteValue(value, type));
  }
  if (
    first !== undefined &&
    second !== undefined &&
    columns.length === 2 &&
    !coercions
  ) {
    const left = joinValue(row, first),
      right = joinValue(row, second);
    if (
      (left === null && !nullsMatch?.[0]) ||
      (right === null && !nullsMatch?.[1])
    ) {
      return null;
    }
    return left === null || right === null
      ? rowKey([left, right])
      : pairHashKey(left, right);
  }
  const values = columns.map((column, index) => {
    const value = joinValue(row, column);
    const type = coercions?.[index];
    return value === null || !type ? value : promoteValue(value, type);
  });
  const hasUnmatchedNull = values.some((value, index) =>
    value === null && !nullsMatch?.[index]
  );
  return hasUnmatchedNull ? null : rowKey(values);
}

export function evaluatedJoinKey(
  row: SqlRow,
  evaluators: readonly Evaluate[],
  coercions: readonly (ComparisonCoercion | undefined)[] | undefined,
  nullsMatch?: readonly boolean[],
): HashKey | null {
  const values = evaluators.map((evaluate) => evaluate(row));
  return joinKey(
    values,
    values.map((_value, index) => index),
    coercions,
    nullsMatch,
  );
}

export function hasHashKeys(
  keys: readonly [number, number][],
  expressions?: readonly Evaluate[],
): boolean {
  return keys.length !== 0 || Boolean(expressions?.length);
}

export function rowsFor(relation: Pick<JoinInput, 'estimatedRows'>): number {
  return relation.estimatedRows ?? defaultEstimatedJoinRows;
}

export function joinKeyGroups(
  left: ScopeColumn,
  right: ScopeColumn,
  leftRows: number,
  rightRows: number,
): number {
  if (left.distinctValues === 0 || right.distinctValues === 0) {
    return 0;
  }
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
    const keyGroups = joinKeyGroups(
      joinColumn(left.columns, a),
      joinColumn(right.columns, b),
      leftRows,
      rightRows,
    );
    if (keyGroups === 0) {
      return 0;
    }
    groups = Math.max(groups, keyGroups);
  }
  return (leftRows * rightRows) / groups;
}

function distinctKeys(probe: Relation, position: number): number {
  return joinColumn(probe.columns, position).distinctValues ?? rowsFor(probe);
}

export { standardRuntimeFilterKeyCap } from './join-policy.ts';

export function filterKeyLimit(probe: Relation, position: number): number {
  const distinct = distinctKeys(probe, position);
  const narrowScan =
    probe.plan.operator === 'Scan' &&
    probe.columns.length <= maxNarrowScanKeyColumns;
  return narrowScan
    ? Math.min(
        narrowScanRuntimeFilterKeyCap,
        distinct / narrowScanKeyDivisor,
      )
    : Math.max(
        Math.min(
          standardRuntimeFilterKeyCap,
          distinct / standardFilterKeyDivisor,
        ),
        Math.min(smallIndexKeyCap, distinct / smallIndexKeyDivisor),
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
        (typeof key !== 'number' ||
          key < minimumSigned32 ||
          key > maximumSigned32))
    ) {
      return;
    }
    if (
      typeof key === 'bigint' &&
      (key < minimumSigned64 || key >= signed64Limit)
    ) {
      return;
    }
    values.push(key);
  }
  return { column: position, values };
}
