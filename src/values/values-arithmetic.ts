import { invalidArgument, SqlError } from '../shared/errors.ts';
import {
  maximumDecimalPrecision,
  maximumSigned32,
  minimumSigned32,
  nanosecondsPerMicrosecond,
  signed32Bits,
  signed64Bits,
} from './constants.ts';
import { nanosPerDay, shiftMonths, timestamp } from './timestamp.ts';
import type { SqlTimestamp } from './timestamp.ts';
import {
  calendarInterval,
  convertInterval,
  interval,
  isIntervalType,
  microsPerDay,
} from './interval.ts';
import type { SqlInterval, SqlIntervalType } from './interval.ts';
import type { Decimal, SqlDate, SqlValue, SqlType } from './values-core.ts';
import {
  numericTypes,
  comparisonCoercion,
  commonType,
  mergeTypes,
  decimal,
  date,
  isDecimal,
  isDate,
  isTimestamp,
  isInterval,
  sqlNumber,
  power10,
  signedInteger,
  exactInteger,
  asDecimal,
} from './values-core.ts';
import { valueType } from './values-type.ts';

import {
  decimalAggregateType,
  decimalArithmeticType,
  decimalResult,
  decimalValueType,
} from './decimal-type.ts';
import type { DecimalOperator, DecimalType } from './decimal-type.ts';

type Arithmetic = DecimalOperator;
type NonDivisionArithmetic = Exclude<Arithmetic, '/'>;
type NumericOperators<Value> = Readonly<
  Record<NonDivisionArithmetic, (left: Value, right: Value) => Value>
>;

const bigintOperations: NumericOperators<bigint> = {
  '+': (left, right) => left + right,
  '-': (left, right) => left - right,
  '*': (left, right) => left * right,
  '%': (left, right) => left % right,
};

const numberOperations: NumericOperators<number> = {
  '+': (left, right) => left + right,
  '-': (left, right) => left - right,
  '*': (left, right) => left * right,
  '%': (left, right) => left % right,
};

export function align(
  left: Decimal,
  right: Decimal,
): [bigint, bigint, number] {
  if (left.scale === right.scale) {
    return [left.coefficient, right.coefficient, left.scale];
  }
  const scale = Math.max(left.scale, right.scale);
  return [
    left.coefficient * power10(scale - left.scale),
    right.coefficient * power10(scale - right.scale),
    scale,
  ];
}

function temporalType(
  value: SqlType,
): value is 'date' | 'timestamp' | 'timestamptz' {
  return (
    value === 'date' || value === 'timestamp' || value === 'timestamptz'
  );
}

function scaledIntervalType(type: SqlIntervalType): SqlIntervalType {
  return calendarInterval(type)
    ? 'interval year to month'
    : 'interval day to second';
}

function intervalResult(
  op: Arithmetic,
  left: SqlType,
  right: SqlType,
): SqlType | undefined {
  const leftInterval = isIntervalType(left);
  const rightInterval = isIntervalType(right);
  const additive = op === '+' || op === '-';
  if (additive && leftInterval && rightInterval) {
    return mergeTypes(left, right);
  }
  if (leftInterval && additive && right === 'unknown') {
    return left;
  }
  if (rightInterval && additive && left === 'unknown') {
    return right;
  }
  if (
    leftInterval &&
    (op === '*' || op === '/') &&
    (right === 'unknown' || numericTypes.includes(right))
  ) {
    return scaledIntervalType(left);
  }
  if (
    rightInterval &&
    op === '*' &&
    (left === 'unknown' || numericTypes.includes(left))
  ) {
    return scaledIntervalType(right);
  }
}

function dateOffset(
  op: Arithmetic,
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

function temporalResult(
  op: Arithmetic,
  left: SqlType,
  right: SqlType,
): SqlType | undefined {
  const leftTime = temporalType(left);
  const rightTime = temporalType(right);
  const additive = op === '+' || op === '-';
  if (leftTime && additive && isIntervalType(right)) {
    const dateWithTime =
      left === 'date' &&
      right !== 'interval day' &&
      !calendarInterval(right);
    return dateWithTime ? 'timestamp' : left;
  }
  if (isIntervalType(left) && rightTime && op === '+') {
    return temporalResult(op, right, left);
  }
  if (leftTime && rightTime && op === '-') {
    if (left === 'date' && right === 'date') {
      return 'interval day';
    }
    if (left === right || left === 'date' || right === 'date') {
      return 'interval day to second';
    }
  }
  if (dateOffset(op, left, right)) {
    return 'date';
  }
  if (leftTime && right === 'unknown' && additive) {
    return left;
  }
}

export function arithmeticType(
  op: Arithmetic,
  left: SqlType,
  right: SqlType,
): SqlType {
  if (
    !isIntervalType(left) &&
    !isIntervalType(right) &&
    !temporalType(left) &&
    !temporalType(right)
  ) {
    const common =
      arithmeticCoercion(left, right) ?? commonType(left, right);
    return op === '/' && common !== 'decimal'
      ? 'double'
      : (common ?? 'unknown');
  }
  const result =
    intervalResult(op, left, right) ?? temporalResult(op, left, right);
  if (result) {
    return result;
  }
  throw invalidArgument(`Cannot apply ${op} to ${left} and ${right}`);
}

export function arithmeticCoercion(
  left: SqlType,
  right: SqlType,
): SqlType | undefined {
  if (left === 'string' && right === 'string') {
    return 'double';
  }
  if (
    (left === 'string' && numericTypes.includes(right)) ||
    (right === 'string' && numericTypes.includes(left))
  ) {
    return comparisonCoercion([left, right]);
  }
}

function roundedQuotient(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) {
    throw new SqlError('DIVISION_BY_ZERO', 'Division by zero');
  }
  const remainder = numerator % denominator;
  const direction = numerator < 0n === denominator < 0n ? 1n : -1n;
  const absolute = (value: bigint) => (value < 0n ? -value : value);
  return (
    numerator / denominator +
    (absolute(remainder) * 2n >= absolute(denominator) ? direction : 0n)
  );
}

export function decimalQuotient(
  left: Decimal,
  right: Decimal,
  type: DecimalType,
): Decimal {
  const exponent = type.scale - left.scale + right.scale;
  const numerator = left.coefficient * power10(Math.max(0, exponent));
  const denominator = right.coefficient * power10(Math.max(0, -exponent));
  return decimalResult(
    decimal(roundedQuotient(numerator, denominator), type.scale),
    type,
  );
}

export function finishDecimalAggregate(
  name: 'sum' | 'avg',
  sum: Decimal,
  count: bigint,
  input: DecimalType | undefined,
): Decimal {
  const result = decimalAggregateType(
    name,
    input ?? { precision: maximumDecimalPrecision, scale: sum.scale },
  );
  return name === 'avg'
    ? decimalQuotient(sum, decimal(count), result)
    : decimalResult(sum, result);
}

function instant(value: SqlDate | SqlTimestamp): bigint {
  return isDate(value)
    ? BigInt(value.day) * nanosPerDay
    : value.epochNanoseconds;
}

function shiftTime(
  value: SqlDate | SqlTimestamp,
  by: SqlInterval,
  subtract: boolean,
  type: SqlType,
): SqlDate | SqlTimestamp {
  const step = subtract ? -by.value : by.value;
  if (isDate(value) && by.type === 'interval day') {
    return date(
      Number(
        signedInteger(
          BigInt(value.day) + step / microsPerDay,
          signed32Bits,
        ),
      ),
    );
  }
  const epoch = instant(value);
  const result = calendarInterval(by.type)
    ? shiftMonths(epoch, step)
    : epoch + step * nanosecondsPerMicrosecond;
  if (type === 'date') {
    return date(Number(signedInteger(result / nanosPerDay, signed32Bits)));
  }
  signedInteger(result / nanosecondsPerMicrosecond, signed64Bits);
  return timestamp(result, type === 'timestamptz');
}

function temporalArithmetic(
  op: Arithmetic,
  left: Exclude<SqlValue, null>,
  right: Exclude<SqlValue, null>,
): SqlValue {
  const type = arithmeticType(op, valueType(left), valueType(right));
  if (isInterval(left) && isInterval(right)) {
    const target = intervalResultType(type);
    const leftIntervalValue = convertInterval(left, target).value;
    const rightIntervalValue = convertInterval(right, target).value;
    return interval(
      op === '+'
        ? leftIntervalValue + rightIntervalValue
        : leftIntervalValue - rightIntervalValue,
      target,
    );
  }
  if (isDate(left) || isTimestamp(left)) {
    if (isInterval(right)) {
      return shiftTime(left, right, op === '-', type);
    }
    if (isDate(right) || isTimestamp(right)) {
      return interval(
        (instant(left) - instant(right)) / nanosecondsPerMicrosecond,
        intervalResultType(type),
      );
    }
    if (isDate(left)) {
      return date(
        Number(
          signedInteger(
            BigInt(left.day) +
              (op === '-' ? -1n : 1n) * exactInteger(right),
            signed32Bits,
          ),
        ),
      );
    }
  }
  if (isDate(right) || isTimestamp(right)) {
    if (isInterval(left)) {
      return shiftTime(right, left, false, type);
    }
    if (isDate(right)) {
      return date(
        Number(
          signedInteger(
            BigInt(right.day) + exactInteger(left),
            signed32Bits,
          ),
        ),
      );
    }
  }
  const leftInterval = isInterval(left);
  const value = leftInterval ? left : right;
  if (!isInterval(value)) {
    throw invalidArgument(`Cannot apply ${op} to temporal values`);
  }
  const factor = asDecimal(leftInterval ? right : left);
  const unit = power10(factor.scale);
  const total =
    op === '/'
      ? roundedQuotient(value.value * unit, factor.coefficient)
      : roundedQuotient(value.value * factor.coefficient, unit);
  return interval(total, intervalResultType(type));
}

function intervalResultType(type: SqlType): SqlIntervalType {
  if (!isIntervalType(type)) {
    throw new SqlError(
      'INTERNAL_ERROR',
      `Expected an interval result, received ${type}`,
    );
  }
  return type;
}

function temporalValue(value: SqlValue): boolean {
  return isInterval(value) || isDate(value) || isTimestamp(value);
}

function numericArithmetic<Value>(
  operations: NumericOperators<Value>,
  op: NonDivisionArithmetic,
  left: Value,
  right: Value,
): Value {
  return operations[op](left, right);
}

export function arithmetic(
  op: Arithmetic,
  left: SqlValue,
  right: SqlValue,
  type: SqlType = 'unknown',
  resultDecimal?: DecimalType,
): SqlValue {
  if (left === null || right === null) {
    return null;
  }
  if (
    (type === 'unknown' || temporalType(type) || isIntervalType(type)) &&
    (temporalValue(left) || temporalValue(right))
  ) {
    return temporalArithmetic(op, left, right);
  }
  if (
    (op === '/' || op === '%') &&
    (isDecimal(right)
      ? right.coefficient === 0n
      : right === 0 || right === 0n)
  ) {
    throw new SqlError('DIVISION_BY_ZERO', 'Division by zero');
  }
  const resultType =
    type === 'unknown'
      ? commonType(valueType(left), valueType(right))
      : type;
  if (resultType === 'decimal') {
    return decimalArithmetic(
      op,
      asDecimal(left),
      asDecimal(right),
      resultDecimal,
    );
  }
  if (op === '/') {
    return sqlNumber(left) / sqlNumber(right);
  }
  if (resultType === 'bigint') {
    return signedInteger(
      numericArithmetic(
        bigintOperations, op, exactInteger(left), exactInteger(right),
      ),
      signed64Bits,
    );
  }
  const result = numericArithmetic(
    numberOperations, op, sqlNumber(left), sqlNumber(right),
  );
  if (resultType === 'integer') {
    if (result === 0) {
      return 0;
    }
    if (
      !Number.isInteger(result) ||
      result < minimumSigned32 ||
      result > maximumSigned32
    ) {
      throw new SqlError(
        'NUMERIC_OUT_OF_RANGE',
        'Integer arithmetic exceeds the signed 32-bit range',
      );
    }
  }
  return result;
}

function decimalArithmetic(
  op: Arithmetic,
  left: Decimal,
  right: Decimal,
  type = decimalArithmeticType(
    op,
    decimalValueType(left),
    decimalValueType(right),
  ),
): Decimal {
  if (op === '/') {
    return decimalQuotient(left, right, type);
  }
  if (op === '*') {
    const product = decimal(
      left.coefficient * right.coefficient,
      left.scale + right.scale,
    );
    return decimalResult(product, type);
  }
  const [leftCoefficient, rightCoefficient, scale] = align(left, right);
  return decimalResult(
    decimal(
      numericArithmetic(
        bigintOperations, op, leftCoefficient, rightCoefficient,
      ),
      scale,
    ),
    type,
  );
}
