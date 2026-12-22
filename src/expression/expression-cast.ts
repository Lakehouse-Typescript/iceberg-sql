import { invalidArgument, SqlError } from '../shared/errors.ts';
import { isTimestampType } from '../values/temporal-types.ts';
import { floorDivide } from '../shared/bigint.ts';
import {
  defaultDecimalPrecision, maximumTimestampPrecision, microsecondPrecision,
  nanosecondsPerSecond, signed32Bits, signed64Bits,
} from '../values/constants.ts';
import type { SqlIntervalType } from '../values/interval.ts';
import type { DataType } from '../parser/ast.ts';
import type { Decimal, SqlType, SqlValue } from '../values/values.ts';
import type { SqlTimestamp } from '../values/timestamp.ts';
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
  requireStandardInterval,
} from '../values/interval.ts';
import {
  castBooleanText, castFloating, numericTypes,
} from '../values/values-core.ts';
import {
  sparkDoubleString,
  sparkFloatString,
} from '../values/values-string.ts';

export { sparkDoubleString, sparkFloatString };

const castTypes = new Map<string, SqlType>([
  ['date', 'date'],
  ['boolean', 'boolean'],
  ['timestamp', 'timestamp'],
  ['timestamptz', 'timestamptz'],
  ['tinyint', 'integer'],
  ['byte', 'integer'],
  ['smallint', 'integer'],
  ['short', 'integer'],
  ['int', 'integer'],
  ['integer', 'integer'],
  ['bigint', 'bigint'],
  ['float', 'double'],
  ['double', 'double'],
  ['double precision', 'double'],
  ['decimal', 'decimal'],
  ['numeric', 'decimal'],
  ['string', 'string'],
  ['text', 'string'],
  ['varchar', 'string'],
]);

export function castType(name: string): SqlType {
  if (isIntervalType(name)) {
    return name;
  }
  return castTypes.get(name) ?? 'unknown';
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

type CastPredicate = (input: SqlType) => boolean;

const dateCastInputs = new Set<SqlType>([
  'date', 'timestamp', 'timestamptz', 'string',
]);
const integralCastInputs = new Set<SqlType>([
  'string', 'boolean', 'timestamp', 'timestamptz',
]);
const castPredicates: Partial<Record<SqlType, CastPredicate>> = {
  string: (input) => !['variant', 'geometry', 'geography'].includes(input),
  boolean: (input) =>
    input === 'boolean' || input === 'string' || numericTypes.includes(input),
  date: (input) => dateCastInputs.has(input),
  timestamp: (input) =>
    dateCastInputs.has(input) || numericTypes.includes(input) ||
    input === 'boolean',
  timestamptz: (input) =>
    dateCastInputs.has(input) || numericTypes.includes(input) ||
    input === 'boolean',
  integer: (input) =>
    isIntervalType(input) || numericTypes.includes(input) ||
    integralCastInputs.has(input),
  bigint: (input) =>
    isIntervalType(input) || numericTypes.includes(input) ||
    integralCastInputs.has(input),
  decimal: (input) =>
    isIntervalType(input) || numericTypes.includes(input) ||
    integralCastInputs.has(input),
  double: (input) =>
    numericTypes.includes(input) || integralCastInputs.has(input),
};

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
  return castPredicates[target]?.(input) ?? false;
}

function checkCastInput(input: SqlType, target: SqlType): void {
  if (!canCast(input, target)) {
    throw invalidArgument(`Cannot cast ${input} to ${target}`);
  }
}

export function bindTryCast(
  type: DataType,
  input: SqlType,
  stringType?: unknown,
): (value: SqlValue) => SqlValue {
  const target = validateCastTarget(type.name);
  checkCastInput(input, target);
  if (target === 'decimal') {
    decimalAtScale(decimal(0n), ...decimalModifiers(type.modifiers));
  } else if (isTimestampType(target)) {
    timestampPrecision(type.modifiers);
  }
  return (value) => {
    if (input === 'unknown') {
      checkCastInput(valueType(value), target);
    }
    try {
      return cast(type, value, input, stringType);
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
  input: SqlType,
): SqlValue {
  if (isInterval(value)) {
    return convertInterval(
      requireStandardInterval(
        value, `Cannot cast calendar_interval to ${name}`,
      ),
      name,
    );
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
  throw invalidArgument(`Cannot cast ${input} to ${name}`);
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
  if (typeof value === 'number') {
    return value !== 0;
  }
  if (typeof value === 'bigint') {
    return value !== 0n;
  }
  if (isDecimal(value)) {
    return value.coefficient !== 0n;
  }
  if (typeof value === 'string') {
    return castBooleanText(value);
  }
  throw invalidArgument('Invalid boolean: ' + sqlString(value));
}

function timestampSeconds(value: SqlTimestamp): bigint {
  return floorDivide(value.epochNanoseconds, nanosecondsPerSecond);
}

function timestampFromNumeric(value: Exclude<SqlValue, null>): bigint {
  if (typeof value === 'boolean') {
    return value ? nanosecondsPerSecond : 0n;
  }
  if (typeof value === 'bigint') {
    return value * nanosecondsPerSecond;
  }
  let numeric: Decimal | undefined;
  if (isDecimal(value)) {
    numeric = value;
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    numeric = decimal(String(value));
  }
  if (!numeric) {
    throw invalidArgument('Invalid numeric timestamp: ' + sqlString(value));
  }
  return numeric.coefficient * nanosecondsPerSecond /
    10n ** BigInt(numeric.scale);
}

function castTimestampTarget(
  value: Exclude<SqlValue, null>,
  name: 'timestamp' | 'timestamptz',
  modifiers?: readonly number[],
): SqlValue {
  if (isTimestamp(value) || isDate(value) || typeof value === 'string') {
    return castTimestamp(value, name === 'timestamptz', modifiers);
  }
  return timestamp(timestampFromNumeric(value), name === 'timestamptz');
}

function castIntegerTarget(
  value: Exclude<SqlValue, null>,
  bits: number,
): SqlValue {
  const asNumber = bits <= signed32Bits;
  if (isTimestamp(value)) {
    const result = signedInteger(timestampSeconds(value), bits);
    return asNumber ? Number(result) : result;
  }
  if (typeof value === 'boolean') {
    if (asNumber) {
      return Number(value);
    }
    return value ? 1n : 0n;
  }
  if (isInterval(value)) {
    const interval = requireStandardInterval(
      value,
      'Cannot cast calendar_interval to an integer',
    );
    const integer = interval.value / intervalEndUnit(interval.type);
    return asNumber ? Number(signedInteger(integer, bits)) : integer;
  }
  const integer = castInteger(value, bits);
  return asNumber ? Number(integer) : integer;
}

function castTextTarget(
  value: Exclude<SqlValue, null>,
  input: SqlType | undefined,
  stringType: unknown,
): string {
  return input === 'double' && typeof value === 'number'
    ? sparkDoubleString(value)
    : sqlString(value, stringType);
}

export function cast(
  { name, modifiers }: DataType,
  value: SqlValue,
  input?: SqlType,
  stringType?: unknown,
): SqlValue {
  if (value === null) {
    return null;
  }
  const target = validateCastTarget(name);
  const source = input && input !== 'unknown' ? input : valueType(value);
  checkCastInput(source, target);
  if (isIntervalType(name)) {
    return castInterval(name, value, source);
  }
  switch (name) {
    case 'date':
      return castToDate(value);
    case 'timestamp':
    case 'timestamptz':
      return castTimestampTarget(value, name, modifiers);
    case 'decimal':
    case 'numeric':
      return castDecimal(value, modifiers);
    case 'tinyint':
    case 'byte':
      return castIntegerTarget(value, 8);
    case 'smallint':
    case 'short':
      return castIntegerTarget(value, 16);
    case 'bigint':
    case 'int':
    case 'integer':
      return castIntegerTarget(
        value, name === 'bigint' ? signed64Bits : signed32Bits,
      );
    case 'double':
    case 'double precision':
      return castDouble(value);
    case 'float':
      return Math.fround(castDouble(value));
    case 'text':
    case 'string':
    case 'varchar':
      return castTextTarget(value, input, stringType);
    case 'boolean':
      return castBoolean(value);
    default:
      throw unsupportedCast(name);
  }
}

function castDouble(value: Exclude<SqlValue, null>): number {
  if (typeof value === 'boolean') {
    return Number(value);
  }
  if (isTimestamp(value)) {
    return Number(value.epochNanoseconds) / Number(nanosecondsPerSecond);
  }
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
    const interval = requireStandardInterval(
      value,
      'Cannot cast calendar_interval to decimal',
    );
    result = interval.type.endsWith('second')
      ? decimal(interval.value, microsecondPrecision)
      : decimal(interval.value / intervalEndUnit(interval.type));
  } else if (isTimestamp(value)) {
    result = decimal(value.epochNanoseconds, maximumTimestampPrecision);
  } else if (typeof value === 'boolean') {
    result = decimal(value ? 1n : 0n);
  } else {
    result = isDecimal(value) ? value : decimal(sqlString(value).trim());
  }
  return decimalAtScale(result, ...decimalModifiers(modifiers), true);
}
