import {
  compositeVectorKey, estimatedJoinInputRows,
    estimateJoinRows, integerJoinFilter, joinKeyGroups,
  runtimeFilterKeyLimit,
} from 'spark-typescript/execution';
import { decimalScale } from '../../query-plan/output-column.ts';
import type { Expr } from '../../parser/ast.ts';
import { columnIndex } from '../../expression/expression.ts';
import type { Evaluate, ScopeColumn } from '../../expression/expression.ts';
import type { Relation, RuntimeFilter } from '../../query-plan/plan.ts';
import {
  defaultEstimatedJoinRows,
  maxNarrowScanKeyColumns,
} from './join-policy.ts';
import {
  hashKey, keyPart, pairHashKey, promoteValue, rowKey,
} from '../../values/values.ts';
import type {
  ComparisonCoercion,
  HashKey,
  SqlRow,
  SqlValue,
} from '../../values/values.ts';
import type { ColumnVector } from '../../table-source/source.ts';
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

export function compileJoinColumnKey(
  input: Relation,
  keys: readonly number[],
  coercions?: readonly (ComparisonCoercion | undefined)[],
  nullsMatch?: readonly boolean[],
) {
  if (keys.length <= 2 || coercions?.some(Boolean) ||
    nullsMatch?.some(Boolean) ||
      keys.some(slot => !['integer', 'bigint', 'decimal', 'string'].includes(
        joinColumn(input.columns, slot).type,
      ))) {
    return (vectors: readonly ColumnVector[], row: number) =>
      joinColumnKey(vectors, row, keys, coercions, nullsMatch);
  }
  const scales = keys.map(slot => {
    const column = joinColumn(input.columns, slot);
    return input.exposesDecimalCoefficients && column.type === 'decimal'
      ? decimalScale(column.icebergType) : undefined;
  });
  return compositeVectorKey(keys, scales, keyPart);
}

export function joinColumnKey(
  vectors: readonly ColumnVector[],
  row: number,
  columns: readonly number[],
  coercions?: readonly (ComparisonCoercion | undefined)[],
  nullsMatch?: readonly boolean[],
): HashKey | null {
  const valueAt = (column: number) =>
    requireValue(vectors[column], 'Missing join key vector').get(row);
  const [first, second] = columns;
  if (first !== undefined && columns.length === 1) {
    const value = valueAt(first);
    const type = coercions?.[0];
    return value === null && !nullsMatch?.[0]
      ? null
      : hashKey(value === null || !type ? value : promoteValue(value, type));
  }
  if (
    first !== undefined && second !== undefined && columns.length === 2 &&
    !coercions
  ) {
    const left = valueAt(first);
    const right = valueAt(second);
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
  const values: SqlValue[] = [];
  for (const [index, column] of columns.entries()) {
    const value = valueAt(column);
    const type = coercions?.[index];
    values.push(value === null || !type ? value : promoteValue(value, type));
  }
  return values.some((value, index) =>
    value === null && !nullsMatch?.[index]
  ) ? null : rowKey(values);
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
  return estimatedJoinInputRows(relation, defaultEstimatedJoinRows);
}

export { joinKeyGroups };

export function estimateJoin(
  left: JoinInput,
  right: JoinInput,
  keys: readonly [number, number][],
): number {
  const leftRows = rowsFor(left);
  const rightRows = rowsFor(right);
  return estimateJoinRows(
    leftRows, rightRows,
    keys.map<[ScopeColumn, ScopeColumn]>(([a, b]) => [
      joinColumn(left.columns, a), joinColumn(right.columns, b),
    ]),
  );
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
  return runtimeFilterKeyLimit(distinct, narrowScan);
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
  return integerJoinFilter(position, column.type,
    keys, filterKeyLimit(probe, position));
}
