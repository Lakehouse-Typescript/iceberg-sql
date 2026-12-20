import { invalidArgument } from '../shared/errors.ts';
import { commonIntervalType, isIntervalSqlType } from './interval.ts';
import type { SqlType } from './values-core.ts';

export const numericTypes: readonly SqlType[] = [
  'integer',
  'bigint',
  'decimal',
  'double',
];

export function commonType(
  left: SqlType,
  right: SqlType,
): SqlType | undefined {
  if (left === 'unknown') {
    return right;
  }
  if (right === 'unknown' || left === right) {
    return left;
  }
  if (isIntervalSqlType(left) && isIntervalSqlType(right)) {
    return commonIntervalType(left, right);
  }
  const leftTypeRank = numericTypes.indexOf(left);
  const rightTypeRank = numericTypes.indexOf(right);
  if (leftTypeRank >= 0 && rightTypeRank >= 0) {
    return numericTypes[Math.max(leftTypeRank, rightTypeRank)];
  }
}

export function mergeTypes(left: SqlType, right: SqlType): SqlType {
  const type = commonType(left, right);
  if (!type) {
    throw invalidArgument(`Cannot combine SQL types ${left} and ${right}`);
  }
  return type;
}

export function checkComparable(left: SqlType, right: SqlType): void {
  if (!comparisonType(left, right)) {
    throw invalidArgument(`Values are not comparable: ${left}, ${right}`);
  }
}

const calendarTypes: readonly SqlType[] = [
  'date',
  'timestamp',
  'timestamptz',
];

function comparisonType(
  left: SqlType,
  right: SqlType,
): SqlType | undefined {
  if (
    left === 'variant' || right === 'variant' ||
    left === 'file' || right === 'file' ||
    left === 'geometry' || right === 'geometry' ||
    left === 'geography' || right === 'geography'
  ) {
    return;
  }
  const common = commonType(left, right);
  if (common) {
    return common;
  }
  if (left === 'string' || right === 'string') {
    const other = left === 'string' ? right : left;
    if (other === 'boolean' || calendarTypes.includes(other)) {
      return other;
    }
    if (numericTypes.includes(other)) {
      return other === 'integer' || other === 'bigint'
        ? 'bigint'
        : 'double';
    }
  }
  if (calendarTypes.includes(left) && calendarTypes.includes(right)) {
    return left === 'timestamptz' || right === 'timestamptz'
      ? 'timestamptz'
      : 'timestamp';
  }
}

export type ComparisonCoercion = SqlType;

export function comparisonCoercion(
  types: readonly SqlType[],
): ComparisonCoercion | undefined {
  const known = new Set(types.filter((type) => type !== 'unknown'));
  if (known.size < 2) {
    return;
  }
  if (
    known.has('string') &&
    [...known].every(
      (type) => type === 'string' || numericTypes.includes(type),
    )
  ) {
    return known.has('decimal') || known.has('double')
      ? 'double'
      : 'bigint';
  }
  let type: SqlType = 'unknown';
  for (const next of known) {
    type = comparisonType(type, next) ?? 'unknown';
    if (type === 'unknown') {
      return;
    }
  }
  if (
    known.has('string') ||
    type === 'double' ||
    calendarTypes.includes(type) ||
    isIntervalSqlType(type)
  ) {
    return type;
  }
}
