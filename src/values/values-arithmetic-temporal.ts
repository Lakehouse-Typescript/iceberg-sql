import { calendarInterval, isIntervalSqlType } from './interval.ts';
import type { SqlType } from './values-core.ts';
import type { DecimalOperator } from './decimal-type.ts';
import { isTimestampType } from './temporal-types.ts';

export function temporalType(
  value: SqlType,
): value is 'date' | 'timestamp' | 'timestamptz' {
  return value === 'date' || isTimestampType(value);
}

function dateOffset(
  op: DecimalOperator,
  left: SqlType,
  right: SqlType,
): boolean {
  const integral = (type: SqlType) =>
    type === 'integer' || type === 'bigint' || type === 'unknown';
  if (left === 'date' && integral(right)) {
    return op === '+' || op === '-';
  }
  return right === 'date' && integral(left) && op === '+';
}

function temporalDifference(
  leftTime: boolean,
  rightTime: boolean,
  left: SqlType,
  right: SqlType,
  op: DecimalOperator,
): SqlType | undefined {
  if (!leftTime || !rightTime || op !== '-') {
    return;
  }
  if (left === 'date' && right === 'date') {
    return 'interval day';
  }
  if (left === right || left === 'date' || right === 'date') {
    return 'interval day to second';
  }
}

export function temporalResult(
  op: DecimalOperator,
  left: SqlType,
  right: SqlType,
): SqlType | undefined {
  const leftTime = temporalType(left);
  const rightTime = temporalType(right);
  const additive = op === '+' || op === '-';
  if (leftTime && additive && isIntervalSqlType(right)) {
    if (left === 'date' && right === 'calendar_interval') {
      return 'date';
    }
    const dateWithTime = left === 'date' && right !== 'interval day' &&
      right !== 'calendar_interval' && !calendarInterval(right);
    return dateWithTime ? 'timestamp' : left;
  }
  if (isIntervalSqlType(left) && rightTime && op === '+') {
    return temporalResult(op, right, left);
  }
  const difference = temporalDifference(leftTime, rightTime, left, right, op);
  if (difference) {
    return difference;
  }
  if (dateOffset(op, left, right)) {
    return 'date';
  }
  if (leftTime && right === 'unknown' && additive) {
    return left;
  }
}
