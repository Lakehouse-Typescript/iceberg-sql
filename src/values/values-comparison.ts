import { invalidArgument } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import type { SqlInterval } from './interval.ts';
import {
  commonIntervalType,
  convertInterval,
  isCalendarInterval,
} from './interval.ts';
import type { SqlValue, SqlRow, ComparisonCoercion } from './values-core.ts';
import {
  castDate,
  isDecimal,
  isDate,
  isTimestamp,
  isInterval,
  isStruct,
  isList,
  isMap,
  sqlString,
  asDecimal,
  promoteValue,
} from './values-core.ts';
import { align } from './values-arithmetic.ts';
import { keyPart } from './values-keys.ts';
import { structFieldOrder } from './struct-field-order.ts';

type Primitive = string | number | bigint | boolean;
type NonNull = Exclude<SqlValue, null>;

const surrogate = /[\uD800-\uDFFF]/;
const encoder = new TextEncoder();

function stringOrder(left: string, right: string): number {
  if (left === right || (!surrogate.test(left) && !surrogate.test(right))) {
    return ordered(left, right);
  }
  return byteOrder(encoder.encode(left), encoder.encode(right)) ||
    ordered(left, right);
}

function byteOrder(left: Uint8Array, right: Uint8Array): number {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const difference = requireValue(left[index], 'Missing comparison byte') -
      requireValue(right[index], 'Missing comparison byte');
    if (difference) {
      return difference;
    }
  }
  return left.length - right.length;
}

function primitiveOrder(left: Primitive, right: Primitive): number {
  if (typeof left === 'string' && typeof right === 'string') {
    return stringOrder(left, right);
  }
  if (typeof left === 'number' && Number.isNaN(left)) {
    return Number.isNaN(right) ? 0 : 1;
  }
  if (typeof right === 'number' && Number.isNaN(right)) {
    return -1;
  }
  return ordered(left, right);
}

function ordered(left: Primitive, right: Primitive): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

function compareIntervals(left: SqlInterval, right: SqlInterval): number {
  if (isCalendarInterval(left) || isCalendarInterval(right)) {
    const first = intervalComponents(left);
    const second = intervalComponents(right);
    if (first.months !== second.months) {
      return first.months < second.months ? -1 : 1;
    }
    if (first.days !== second.days) {
      return first.days < second.days ? -1 : 1;
    }
    if (first.microseconds !== second.microseconds) {
      return first.microseconds < second.microseconds ? -1 : 1;
    }
    return 0;
  }
  const type =
    left.type === right.type
      ? left.type
      : commonIntervalType(left.type, right.type);
  if (!type) {
    throw invalidArgument(
      `Values are not comparable: ${left.type}, ${right.type}`,
    );
  }
  return ordered(
    convertInterval(left, type).value,
    convertInterval(right, type).value,
  );
}

function intervalComponents(value: SqlInterval) {
  if (isCalendarInterval(value)) {
    return value;
  }
  return value.type === 'interval year' ||
      value.type === 'interval year to month' ||
      value.type === 'interval month'
    ? { months: value.value, days: 0n, microseconds: 0n }
    : { months: 0n, days: 0n, microseconds: value.value };
}

function compareDecimals(left: NonNull, right: NonNull): number {
  if (
    typeof left === 'number' &&
    !Number.isFinite(left) &&
    isDecimal(right)
  ) {
    return left === -Infinity ? -1 : 1;
  }
  if (
    typeof right === 'number' &&
    !Number.isFinite(right) &&
    isDecimal(left)
  ) {
    return right === -Infinity ? 1 : -1;
  }
  const leftDecimal = asDecimal(left);
  const rightDecimal = asDecimal(right);
  if (leftDecimal.scale === rightDecimal.scale) {
    return ordered(leftDecimal.coefficient, rightDecimal.coefficient);
  }
  const [leftCoefficient, rightCoefficient] = align(
    leftDecimal, rightDecimal,
  );
  return ordered(leftCoefficient, rightCoefficient);
}

function temporalOrder(left: NonNull, right: NonNull): number | undefined {
  if (
    typeof left === 'object' && left.kind === 'time' &&
    typeof right === 'object' && right.kind === 'time'
  ) {
    return ordered(left.microseconds, right.microseconds);
  }
  if (isDate(left)) {
    if (isDate(right)) {
      return left.day - right.day;
    }
    if (typeof right === 'string') {
      return left.day - castDate(right).day;
    }
  }
  if (isDate(right) && typeof left === 'string') {
    return castDate(left).day - right.day;
  }
  if (
    isTimestamp(left) &&
    isTimestamp(right) &&
    left.withTimeZone === right.withTimeZone
  ) {
    return ordered(left.epochNanoseconds, right.epochNanoseconds);
  }
}

function compoundOrder(left: NonNull, right: NonNull): number | undefined {
  if (
    typeof left === 'object' && left.kind === 'binary' &&
    typeof right === 'object' && right.kind === 'binary'
  ) {
    return byteOrder(left.bytes, right.bytes);
  }
  if (isList(left) && isList(right)) {
    return compareRows(left.elements, right.elements);
  }
  if (isStruct(left) && isStruct(right)) {
    const keys = structFieldOrder(left);
    const other = structFieldOrder(right);
    if (
      keys.length === other.length &&
      keys.every((key, index) => key === other[index])
    ) {
      return compareRows(
        keys.map((key) => left.fields[key] ?? null),
        keys.map((key) => right.fields[key] ?? null),
      );
    }
  }
}

function numeric(value: NonNull): value is number | bigint {
  return typeof value === 'number' || typeof value === 'bigint';
}

export function compare(left: NonNull, right: NonNull): number {
  if (
    typeof left === typeof right &&
    typeof left !== 'object' &&
    typeof right !== 'object'
  ) {
    return primitiveOrder(left, right);
  }
  if (isInterval(left) && isInterval(right)) {
    return compareIntervals(left, right);
  }
  if (isDecimal(left) || isDecimal(right)) {
    return compareDecimals(left, right);
  }
  const specialized =
    temporalOrder(left, right) ?? compoundOrder(left, right);
  if (specialized !== undefined) {
    return specialized;
  }
  if (numeric(left) && numeric(right)) {
    return primitiveOrder(left, right);
  }
  if (
    (typeof left === 'object' && left.kind === 'variant') ||
    (typeof right === 'object' && right.kind === 'variant')
  ) {
    throw invalidArgument('VARIANT values are not comparable');
  }
  if (
    (typeof left === 'object' && left.kind === 'file') ||
    (typeof right === 'object' && right.kind === 'file')
  ) {
    throw invalidArgument('FILE values are not comparable');
  }
  throw invalidArgument(
    `Values are not comparable: ${sqlString(left)}, ${sqlString(right)}`,
  );
}

function compareRows(left: SqlRow, right: SqlRow): number {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const leftValue = left[index] ?? null;
    const rightValue = right[index] ?? null;
    const difference =
      leftValue === null || rightValue === null
        ? Number(rightValue === null) - Number(leftValue === null)
        : compare(leftValue, rightValue);
    if (difference) {
      return difference;
    }
  }
  return left.length - right.length;
}

export function equal(left: SqlValue, right: SqlValue): boolean | null {
  if (left === null || right === null) {
    return null;
  }
  if (typeof left === typeof right && typeof left !== 'object') {
    return (
      left === right ||
      (typeof left === 'number' && Number.isNaN(left) && Number.isNaN(right))
    );
  }
  if (
    (isMap(left) && isMap(right)) ||
    (isStruct(left) && isStruct(right)) ||
    (isList(left) && isList(right))
  ) {
    return keyPart(left) === keyPart(right);
  }
  return compare(left, right) === 0;
}

export function truth(value: SqlValue): boolean | null {
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  throw invalidArgument(
    `Expected a boolean value, received ${sqlString(value)}`,
  );
}

export function prepareMembership(
  values: readonly SqlValue[],
  negate: boolean,
  hash: boolean,
  coercion?: ComparisonCoercion,
  retain?: (value: SqlValue) => void,
): (value: SqlValue) => SqlValue {
  if (!values.length) {
    return () => negate;
  }
  const includesNull = values.includes(null);
  const promote = (value: NonNull) =>
    coercion ? promoteValue(value, coercion) : value;
  let contains: (value: SqlValue) => boolean;
  if (hash) {
    const keys = new Set<string>();
    for (const value of values) {
      if (value !== null) {
        const key = keyPart(promote(value));
        if (!keys.has(key)) {
          retain?.(key);
          keys.add(key);
        }
      }
    }
    contains = (value) => keys.has(keyPart(value));
  } else {
    const candidates: SqlValue[] = [];
    for (const value of values) {
      if (value !== null) {
        const candidate = promote(value);
        retain?.(candidate);
        candidates.push(candidate);
      }
    }
    contains = (value) =>
      candidates.some((candidate) => equal(value, candidate));
  }
  return (value) => {
    if (value === null) {
      return null;
    }
    if (coercion) {
      value = promoteValue(value, coercion);
    }
    if (contains(value)) {
      return !negate;
    }
    if (includesNull) {
      return null;
    }
    return negate;
  };
}
