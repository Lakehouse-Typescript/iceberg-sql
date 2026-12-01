import { invalidArgument, SqlError } from '../shared/errors.ts';
import { fixedWidthClockFieldDigits } from '../shared/numeric-constants.ts';
import { structFieldOrder } from './struct-field-order.ts';
import {
  maximumDecimalExponent,
  maximumDecimalPrecision,
  microsecondPrecision,
  microsecondsPerDay,
  microsecondsPerSecond,
  millisecondsPerDay,
  signed64Bits,
  secondsPerHourBigInt,
  secondsPerMinuteBigInt,
} from './constants.ts';
import {
  formatTimestamp, nanosPerDay, timestamp, timestampText,
} from './timestamp.ts';
import type { SqlTimestamp } from './timestamp.ts';
import {
  convertInterval,
  formatInterval,
  isIntervalType,
} from './interval.ts';
import type { SqlInterval, SqlIntervalType } from './interval.ts';
import type { SqlFile } from './values-file.ts';
import {
  castBooleanText, castFloating,
} from './values-string.ts';

export { castBooleanText, castFloating } from './values-string.ts';

export const dayMs = millisecondsPerDay;

export interface Decimal {
  readonly kind: 'decimal';
  readonly coefficient: bigint;
  readonly scale: number;
}

export interface SqlDate {
  readonly kind: 'date';
  readonly day: number;
}

export interface SqlTime {
  readonly kind: 'time';
  readonly microseconds: bigint;
}

export interface SqlBinary {
  readonly kind: 'binary';
  readonly bytes: Uint8Array;
}

export interface SqlVariant {
  readonly kind: 'variant';
  readonly metadata: Uint8Array;
  readonly value: Uint8Array;
}

export interface SqlStruct {
  readonly kind: 'struct';
  readonly fields: Readonly<Record<string, SqlValue>>;
}

export interface SqlList {
  readonly kind: 'list';
  readonly elements: readonly SqlValue[];
}

export interface SqlMap {
  readonly kind: 'map';
  readonly entries: readonly (readonly [SqlValue, SqlValue])[];
}

export type SqlValue =
  | null
  | boolean
  | number
  | bigint
  | string
  | Decimal
  | SqlDate
  | SqlTime
  | SqlBinary
  | SqlVariant
  | SqlFile
  | SqlTimestamp
  | SqlInterval
  | SqlStruct
  | SqlList
  | SqlMap;
export type SqlRow = readonly SqlValue[];
export type SqlType =
  | 'boolean'
  | 'integer'
  | 'bigint'
  | 'double'
  | 'string'
  | 'date'
  | 'time'
  | 'binary'
  | 'variant'
  | 'file'
  | 'timestamp'
  | 'timestamptz'
  | 'decimal'
  | 'struct'
  | 'list'
  | 'map'
  | 'unknown'
  | SqlIntervalType;

export {
  checkComparable,
  commonType,
  comparisonCoercion,
  mergeTypes,
  numericTypes,
} from './values-coercion.ts';
export type { ComparisonCoercion } from './values-coercion.ts';

export function decimal(value: string | bigint, scale = 0): Decimal {
  if (typeof value === 'bigint') {
    if (!Number.isSafeInteger(scale) || scale < 0) {
      throw invalidArgument('Invalid decimal scale');
    }
    return { kind: 'decimal', coefficient: value, scale };
  }
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(value);
  if (!match || !(match[2] || match[3])) {
    throw invalidArgument(`Invalid decimal: ${value}`);
  }
  const fraction = match[3] ?? '';
  const coefficient = BigInt(match[1] + (match[2] + fraction || '0'));
  const places = fraction.length - Number(match[4] ?? 0);
  if (
    !Number.isSafeInteger(places) ||
    Math.abs(places) > maximumDecimalExponent
  ) {
    throw new SqlError(
      'NUMERIC_OUT_OF_RANGE',
      'Decimal exponent is outside the supported range',
    );
  }
  return places < 0
    ? decimal(coefficient * power10(-places))
    : decimal(coefficient, places);
}

export function decimalAtScale(
  value: Decimal,
  precision: number,
  scale: number,
  round = false,
): Decimal {
  if (
    !Number.isSafeInteger(precision) ||
    !Number.isSafeInteger(scale) ||
    precision < 1 ||
    precision > maximumDecimalPrecision ||
    scale < 0 ||
    scale > precision
  ) {
    throw invalidArgument(
      'Decimal precision and scale must satisfy ' +
        `1 <= precision <= ${maximumDecimalPrecision} and ` +
        '0 <= scale <= precision',
    );
  }
  const difference = scale - value.scale;
  let coefficient = value.coefficient;
  if (difference >= 0) {
    if (difference >= precision && coefficient !== 0n) {
      const message = 'Decimal exceeds target precision';
      throw new SqlError('NUMERIC_OUT_OF_RANGE', message);
    }
    coefficient *= power10(difference);
  } else {
    coefficient = reduceScale(
      value,
      scale,
      round,
      'Decimal exceeds target scale. Use an explicit CAST to round it.',
    );
  }
  const limit = power10(precision);
  if (coefficient >= limit || coefficient <= -limit) {
    const message = 'Decimal exceeds target precision';
    throw new SqlError('NUMERIC_OUT_OF_RANGE', message);
  }
  return decimal(coefficient, scale);
}

export function roundDecimal(value: Decimal, scale: number): Decimal {
  if (scale >= value.scale) {
    return value;
  }
  const outputScale = Math.max(0, scale);
  const magnitude =
    value.coefficient < 0n ? -value.coefficient : value.coefficient;
  if (value.scale - scale > String(magnitude).length) {
    return decimal(0n, outputScale);
  }
  const coefficient = reduceScale(
    value,
    scale,
    true,
    'Expected a decimal value',
  );
  return decimal(
    scale < 0 ? coefficient * power10(-scale) : coefficient,
    outputScale,
  );
}

export function formatDecimal(value: Decimal): string {
  const negative = value.coefficient < 0n;
  const absolute = negative ? -value.coefficient : value.coefficient;
  const digits = String(absolute).padStart(value.scale + 1, '0');
  const magnitude =
    value.scale === 0
      ? digits
      : `${digits.slice(0, -value.scale)}.${digits.slice(-value.scale)}`;
  return negative ? `-${magnitude}` : magnitude;
}

export function date(value: string | number): SqlDate {
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return { kind: 'date', day: value };
  }
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw invalidArgument(`Invalid date: ${value}`);
  }
  const day = Date.parse(`${value}T00:00:00Z`) / dayMs;
  if (
    !Number.isSafeInteger(day) ||
    formatDate({ kind: 'date', day }) !== value
  ) {
    throw invalidArgument(`Invalid date: ${value}`);
  }
  return { kind: 'date', day };
}

export function castDate(value: string): SqlDate {
  const match =
    /^([+-]?\d{4,7})(?:-(\d{1,2})(?:-(\d{1,2}))?)?(?:[ T].*)?$/.exec(
      value.trim(),
    );
  if (!match) {
    throw invalidArgument(`Invalid date: ${value}`);
  }
  const year = Number(match[1]),
    month = Number(match[2] ?? 1),
    day = Number(match[3] ?? 1);
  const result = new Date(0);
  const milliseconds = result.setUTCFullYear(year, month - 1, day);
  if (
    !Number.isFinite(milliseconds) ||
    result.getUTCFullYear() !== year ||
    result.getUTCMonth() !== month - 1 ||
    result.getUTCDate() !== day
  ) {
    throw invalidArgument(`Invalid date: ${value}`);
  }
  return date(milliseconds / dayMs);
}

export function formatDate(value: SqlDate): string {
  const iso = new Date(value.day * dayMs).toISOString();
  return iso.slice(0, iso.indexOf('T'));
}

export function dateYear(value: SqlDate): number {
  return new Date(value.day * dayMs).getUTCFullYear();
}

export function isDecimal(value: SqlValue): value is Decimal {
  return (
    value !== null && typeof value === 'object' && value.kind === 'decimal'
  );
}

export function isDate(value: SqlValue): value is SqlDate {
  return (
    value !== null && typeof value === 'object' && value.kind === 'date'
  );
}

export function isTimestamp(value: SqlValue): value is SqlTimestamp {
  return (
    value !== null &&
    typeof value === 'object' &&
    value.kind === 'timestamp'
  );
}

export function isInterval(value: SqlValue): value is SqlInterval {
  return (
    value !== null && typeof value === 'object' && value.kind === 'interval'
  );
}

export function isStruct(value: SqlValue): value is SqlStruct {
  return (
    value !== null && typeof value === 'object' && value.kind === 'struct'
  );
}

export function isList(value: SqlValue): value is SqlList {
  return (
    value !== null && typeof value === 'object' && value.kind === 'list'
  );
}

export function isMap(value: SqlValue): value is SqlMap {
  return (
    value !== null && typeof value === 'object' && value.kind === 'map'
  );
}

export function time(microseconds: bigint): SqlTime {
  if (microseconds < 0n || microseconds >= microsecondsPerDay) {
    throw invalidArgument('Time must be within one day');
  }
  return { kind: 'time', microseconds };
}

export function binary(bytes: Uint8Array): SqlBinary {
  return { kind: 'binary', bytes };
}

function formatTime({ microseconds }: SqlTime): string {
  const seconds = microseconds / microsecondsPerSecond;
  const clock = [
    seconds / secondsPerHourBigInt,
    (seconds / secondsPerMinuteBigInt) % secondsPerMinuteBigInt,
    seconds % secondsPerMinuteBigInt,
  ]
    .map((part) => String(part).padStart(fixedWidthClockFieldDigits, '0'))
    .join(':');
  const fraction = String(microseconds % microsecondsPerSecond)
    .padStart(microsecondPrecision, '0')
    .replace(/0+$/, '');
  return fraction ? `${clock}.${fraction}` : clock;
}

export function sqlString(value: Exclude<SqlValue, null>): string {
  if (isDecimal(value)) {
    return formatDecimal(value);
  }
  if (isDate(value)) {
    return formatDate(value);
  }
  if (isTimestamp(value)) {
    return formatTimestamp(value).replace('T', ' ');
  }
  if (isInterval(value)) {
    return formatInterval(value);
  }
  if (typeof value === 'object') {
    switch (value.kind) {
      case 'time':
        return formatTime(value);
      case 'binary':
        return new TextDecoder().decode(value.bytes);
      case 'variant':
        throw invalidArgument('Cannot convert VARIANT to text');
      case 'file':
        throw invalidArgument('Cannot convert FILE to text');
    }
  }
  if (isStruct(value)) {
    return `{${structFieldOrder(value).map((name) =>
      nestedSqlString(value.fields[name] ?? null),
    ).join(', ')}}`;
  }
  if (isList(value)) {
    return `[${value.elements.map(nestedSqlString).join(', ')}]`;
  }
  if (isMap(value)) {
    return `{${value.entries.map(([key, item]) =>
      `${nestedSqlString(key)} -> ${nestedSqlString(item)}`,
    ).join(', ')}}`;
  }
  return String(value);
}

function nestedSqlString(value: SqlValue): string {
  return value === null ? 'null' : sqlString(value);
}

export function sqlNumber(value: SqlValue): number {
  if (typeof value === 'number' || typeof value === 'bigint') {
    return Number(value);
  }
  if (isDecimal(value)) {
    return Number(`${value.coefficient}e-${value.scale}`);
  }
  throw invalidArgument(`Expected a numeric value, received ${value}`);
}

const powers = Array.from(
  { length: maximumDecimalPrecision + 1 },
  (_, scale) => 10n ** BigInt(scale),
);

export function power10(scale: number): bigint {
  return powers[scale] ?? 10n ** BigInt(scale);
}

function reduceScale(
  value: Decimal,
  scale: number,
  round: boolean,
  error: string,
): bigint {
  const factor = power10(value.scale - scale);
  const remainder = value.coefficient % factor;
  if (remainder !== 0n && !round) {
    throw invalidArgument(error);
  }
  const whole = value.coefficient / factor;
  const absolute = remainder < 0n ? -remainder : remainder;
  return round && absolute * 2n >= factor
    ? whole + (remainder < 0n ? -1n : 1n)
    : whole;
}

export function signedInteger(value: bigint, bits: number): bigint {
  const limit = 1n << BigInt(bits - 1);
  if (value < -limit || value >= limit) {
    throw new SqlError(
      'NUMERIC_OUT_OF_RANGE',
      `Integer exceeds signed ${bits}-bit range`,
    );
  }
  return value;
}
export function exactInteger(value: SqlValue): bigint {
  if (isDecimal(value)) {
    return reduceScale(value, 0, false, 'Expected an exact integer');
  }
  if (
    typeof value === 'bigint' ||
    (typeof value === 'number' && Number.isSafeInteger(value))
  ) {
    return BigInt(value);
  }
  throw invalidArgument('Expected an exact integer');
}

export function castInteger(
  value: Exclude<SqlValue, null>,
  bits: number,
): bigint {
  let integer: bigint;
  if (isDecimal(value)) {
    integer = value.coefficient / power10(value.scale);
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    integer = BigInt(Math.trunc(value));
  } else if (typeof value === 'bigint') {
    integer = value;
  } else if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) {
    integer = BigInt(value.trim());
  } else {
    throw invalidArgument(`Invalid integer: ${sqlString(value)}`);
  }
  return signedInteger(integer, bits);
}

export function asDecimal(value: SqlValue): Decimal {
  if (isDecimal(value)) {
    return value;
  }
  if (
    typeof value === 'bigint' ||
    (typeof value === 'number' && Number.isInteger(value))
  ) {
    return decimal(BigInt(value));
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return decimal(String(value));
  }
  throw invalidArgument(
    `Expected a decimal-compatible value, received ${value}`,
  );
}

export function promoteValue(
  value: Exclude<SqlValue, null>,
  type: SqlType,
): Exclude<SqlValue, null>;
export function promoteValue(value: SqlValue, type: SqlType): SqlValue;
export function promoteValue(value: SqlValue, type: SqlType): SqlValue {
  if (value === null) {
    return null;
  }
  if (type === 'date' && typeof value === 'string') {
    return castDate(value);
  }
  if (type === 'boolean' && typeof value === 'string') {
    return castBooleanText(value);
  }
  if (type === 'timestamp' || type === 'timestamptz') {
    const zoned = type === 'timestamptz';
    if (isDate(value)) {
      return timestamp(BigInt(value.day) * nanosPerDay, zoned);
    }
    if (isTimestamp(value)) {
      return value.withTimeZone === zoned
        ? value
        : timestamp(value.epochNanoseconds, zoned);
    }
    if (typeof value === 'string') {
      return timestampText(value, zoned);
    }
  }
  if (type === 'double') {
    return typeof value === 'string'
      ? castFloating(value)
      : sqlNumber(value);
  }
  if (type === 'decimal') {
    return asDecimal(value);
  }
  if (type === 'bigint') {
    return typeof value === 'string'
      ? castInteger(value, signed64Bits)
      : exactInteger(value);
  }
  if (isIntervalType(type) && isInterval(value)) {
    return convertInterval(value, type);
  }
  return value;
}
