import { invalidArgument, SqlError } from '../shared/errors.ts';
import {
  defaultDecimalPrecision, maximumTimestampPrecision, microsecondPrecision,
  signed32Bits, signed64Bits,
} from '../values/constants.ts';
import type { SqlIntervalType } from '../values/interval.ts';
import type { DataType } from '../parser/ast.ts';
import type { Decimal, SqlType, SqlValue } from '../values/values.ts';
import {
  castDate,
  castInteger,
  date,
  decimal,
  decimalAtScale,
  exactInteger,
  isDate,
  isDecimal,
  isInterval,
  isTimestamp,
  roundDecimal,
  signedInteger,
  sqlNumber,
  sqlString,
  valueType,
} from '../values/values.ts';
import {
  nanosPerDay, timestamp, timestampDay, timestampText,
} from '../values/timestamp.ts';
import {
  calendarInterval,
  convertInterval,
  interval,
  intervalEndUnit,
  isIntervalType,
} from '../values/interval.ts';
import {
  castBooleanText, castFloating, numericTypes,
} from '../values/values-core.ts';

const castTypes: Partial<Record<string, SqlType>> = {
  date: 'date',
  boolean: 'boolean',
  timestamp: 'timestamp',
  timestamptz: 'timestamptz',
  int: 'integer',
  integer: 'integer',
  bigint: 'bigint',
  float: 'double',
  double: 'double',
  'double precision': 'double',
  decimal: 'decimal',
  numeric: 'decimal',
  string: 'string',
  text: 'string',
  varchar: 'string',
};

export function castType(name: string): SqlType {
  if (isIntervalType(name)) {
    return name;
  }
  return Object.hasOwn(castTypes, name)
    ? castTypes[name] ?? 'unknown'
    : 'unknown';
}

function unsupportedCast(name: string): SqlError<'UNSUPPORTED_FEATURE'> {
  return new SqlError(
    'UNSUPPORTED_FEATURE', `Unsupported CAST type: ${name}`,
  );
}

export function validateCastTarget(name: string): SqlType {
  const target = castType(name);
  if (target === 'unknown') {
    throw unsupportedCast(name);
  }
  return target;
}

function canCast(input: SqlType, target: SqlType): boolean {
  if (input === 'unknown') {
    return true;
  }
  if (isIntervalType(target)) {
    return (
      ['string', 'integer', 'bigint', 'decimal'].includes(input) ||
      (isIntervalType(input) &&
        calendarInterval(input) === calendarInterval(target))
    );
  }
  switch (target) {
    case 'string':
      return input !== 'variant';
    case 'boolean':
      return input === 'boolean' || input === 'string';
    case 'date':
    case 'timestamp':
    case 'timestamptz':
      return ['date', 'timestamp', 'timestamptz', 'string'].includes(input);
    case 'integer':
    case 'bigint':
    case 'decimal':
      return (
        isIntervalType(input) || numericTypes.includes(input) ||
        input === 'string'
      );
    case 'double':
      return numericTypes.includes(input) || input === 'string';
    default:
      return false;
  }
}

function checkCastInput(input: SqlType, target: SqlType): void {
  if (!canCast(input, target)) {
    throw invalidArgument(`Cannot cast ${input} to ${target}`);
  }
}

export function bindTryCast(
  type: DataType,
  input: SqlType,
): (value: SqlValue) => SqlValue {
  const target = validateCastTarget(type.name);
  checkCastInput(input, target);
  if (target === 'decimal') {
    decimalAtScale(decimal(0n), ...decimalModifiers(type.modifiers));
  } else if (target === 'timestamp' || target === 'timestamptz') {
    timestampPrecision(type.modifiers);
  }
  return (value) => {
    if (input === 'unknown') {
      checkCastInput(valueType(value), target);
    }
    try {
      return cast(type, value, input);
    } catch (error) {
      if (
        error instanceof SqlError &&
        (error.sqlCode === 'INVALID_ARGUMENT' ||
          error.sqlCode === 'NUMERIC_OUT_OF_RANGE')
      ) {
        return null;
      }
      throw error;
    }
  };
}

function castInterval(
  name: SqlIntervalType,
  value: Exclude<SqlValue, null>,
  input?: SqlType,
): SqlValue {
  if (isInterval(value)) {
    return convertInterval(value, name);
  }
  if (typeof value === 'string') {
    return interval(value, name);
  }
  const unit = intervalEndUnit(name);
  if (isDecimal(value)) {
    return interval(
      roundDecimal(decimal(value.coefficient * unit, value.scale), 0)
        .coefficient,
      name,
    );
  }
  if (
    typeof value === 'bigint' ||
    (input !== 'double' &&
      typeof value === 'number' &&
      Number.isSafeInteger(value))
  ) {
    return interval(exactInteger(value) * unit, name);
  }
  throw invalidArgument(`Cannot cast ${input ?? valueType(value)} to ${name}`);
}

function castToDate(value: Exclude<SqlValue, null>): SqlValue {
  if (isDate(value)) {
    return value;
  }
  if (isTimestamp(value)) {
    return date(timestampDay(value));
  }
  if (typeof value === 'string') {
    return castDate(value);
  }
  throw invalidArgument(`Cannot cast ${valueType(value)} to date`);
}

function castBoolean(value: Exclude<SqlValue, null>): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return castBooleanText(value);
  }
  throw invalidArgument('Invalid boolean: ' + sqlString(value));
}

export function cast(
  { name, modifiers }: DataType,
  value: SqlValue,
  input?: SqlType,
): SqlValue {
  if (value === null) {
    return null;
  }
  if (isIntervalType(name)) {
    return castInterval(name, value, input);
  }
  switch (name) {
    case 'date':
      return castToDate(value);
    case 'timestamp':
    case 'timestamptz':
      return castTimestamp(value, name === 'timestamptz', modifiers);
    case 'decimal':
    case 'numeric':
      return castDecimal(value, modifiers);
    case 'bigint':
      return isInterval(value)
        ? value.value / intervalEndUnit(value.type)
        : castInteger(value, signed64Bits);
    case 'int':
    case 'integer':
      return Number(
        isInterval(value)
          ? signedInteger(
              value.value / intervalEndUnit(value.type),
              signed32Bits,
            )
          : castInteger(value, signed32Bits),
      );
    case 'double':
    case 'double precision':
      return castDouble(value);
    case 'float':
      return Math.fround(castDouble(value));
    case 'text':
    case 'string':
    case 'varchar':
      if (input === 'double' && typeof value === 'number') {
        return sparkDoubleString(value);
      }
      return sqlString(value);
    case 'boolean':
      return castBoolean(value);
    default:
      throw unsupportedCast(name);
  }
}

export function sparkDoubleString(value: number): string {
  if (Number.isNaN(value)) {
    return 'NaN';
  }
  if (value === Infinity) {
    return 'Infinity';
  }
  if (value === -Infinity) {
    return '-Infinity';
  }
  if (Object.is(value, -0)) {
    return '-0.0';
  }
  if (value === 0) {
    return '0.0';
  }
  const magnitude = Math.abs(value);
  if (magnitude >= 1e7 || magnitude < 1e-3) {
    const [mantissa = '', exponent = '0'] = value.toExponential().split('e');
    const decimalMantissa = mantissa.includes('.') ? mantissa : `${mantissa}.0`;
    return `${decimalMantissa}E${Number(exponent)}`;
  }
  const text = String(value);
  return Number.isInteger(value) ? `${text}.0` : text;
}

export function sparkFloatString(value: number): string {
  const rounded = Math.fround(value);
  if (Number.isNaN(rounded)) {
    return 'NaN';
  }
  if (rounded === Infinity) {
    return 'Infinity';
  }
  if (rounded === -Infinity) {
    return '-Infinity';
  }
  if (Object.is(rounded, -0)) {
    return '-0.0';
  }
  if (rounded === 0) {
    return '0.0';
  }
  const magnitude = Math.abs(rounded);
  const scientific = magnitude >= 1e7 || magnitude < 1e-3;
  for (let precision = 1; precision <= 9; precision++) {
    const candidate = rounded.toPrecision(precision);
    if (Math.fround(Number(candidate)) !== rounded) {
      continue;
    }
    if (scientific) {
      if (precision < 2) {
        continue;
      }
      const [mantissa = '', exponent = '0'] = Number(candidate)
        .toExponential(precision - 1)
        .split('e');
      const decimalMantissa = mantissa.includes('.')
        ? mantissa
        : `${mantissa}.0`;
      return `${decimalMantissa}E${Number(exponent)}`;
    }
    const text = Number(candidate).toString();
    return Number.isInteger(rounded) ? `${text}.0` : text;
  }
  return sparkDoubleString(rounded);
}

function castDouble(value: Exclude<SqlValue, null>): number {
  return typeof value === 'number' ||
    typeof value === 'bigint' || isDecimal(value)
    ? sqlNumber(value)
    : castFloating(sqlString(value));
}

function castTimestamp(
  value: Exclude<SqlValue, null>,
  zoned: boolean,
  modifiers?: readonly number[],
): SqlValue {
  let input: string | bigint;
  if (isTimestamp(value)) {
    input = value.epochNanoseconds;
  } else if (isDate(value)) {
    input = BigInt(value.day) * nanosPerDay;
  } else {
    input = sqlString(value);
  }
  const result = typeof input === 'string'
    ? timestampText(input, zoned)
    : timestamp(input, zoned);
  const precision = timestampPrecision(modifiers);
  if (precision === undefined) {
    return result;
  }
  const step = 10n ** BigInt(maximumTimestampPrecision - precision);
  const units = result.epochNanoseconds;
  const half = step / 2n;
  return timestamp(
    ((units + (units < 0n ? -half : half)) / step) * step,
    zoned,
  );
}

function timestampPrecision(
  modifiers?: readonly number[],
): number | undefined {
  if (!modifiers) {
    return;
  }
  const [precision] = modifiers;
  if (
    modifiers.length !== 1 ||
    precision === undefined ||
    precision < 0 ||
    precision > maximumTimestampPrecision
  ) {
    throw invalidArgument(
      `Timestamp precision must be between 0 and ${maximumTimestampPrecision}`,
    );
  }
  return precision;
}

function decimalModifiers(modifiers?: readonly number[]): [number, number] {
  if (modifiers && modifiers.length > 2) {
    throw invalidArgument('Expected DECIMAL(precision, scale)');
  }
  return [modifiers?.[0] ?? defaultDecimalPrecision, modifiers?.[1] ?? 0];
}

function castDecimal(
  value: Exclude<SqlValue, null>,
  modifiers?: readonly number[],
): SqlValue {
  let result: Decimal;
  if (isInterval(value)) {
    result = value.type.endsWith('second')
      ? decimal(value.value, microsecondPrecision)
      : decimal(value.value / intervalEndUnit(value.type));
  } else {
    result = isDecimal(value) ? value : decimal(sqlString(value).trim());
  }
  return decimalAtScale(result, ...decimalModifiers(modifiers), true);
}
