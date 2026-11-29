import { invalidArgument } from '../shared/errors.ts';
import { calendarInterval } from './interval.ts';
import type { SqlValue, SqlRow } from './values-core.ts';
import {
  decimal,
  formatDecimal,
  isDecimal,
  isDate,
  isTimestamp,
  isInterval,
  isStruct,
  isList,
  isMap,
} from './values-core.ts';

export function keyPart(value: SqlValue): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'string') {
    return `s${value}`;
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'object') {
    switch (value.kind) {
      case 'time':
        return `time${value.microseconds}`;
      case 'binary':
        return 'binary' + Array.from(value.bytes, (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join('');
      case 'variant':
        throw invalidArgument('VARIANT values cannot be used as keys');
    }
  }
  if (isDate(value)) {
    return `d${value.day}`;
  }
  if (isTimestamp(value)) {
    return `${value.withTimeZone ? 'z' : 't'}${value.epochNanoseconds}`;
  }
  if (isInterval(value)) {
    const unit = calendarInterval(value.type) ? 'months' : 'micros';
    return `${unit}${value.value}`;
  }
  if (isStruct(value)) {
    return (
      'struct' +
      JSON.stringify(
        Object.entries(value.fields)
          .sort(([a], [b]) => {
            if (a < b) {
              return -1;
            }
            if (a === b) {
              return 0;
            }
            return 1;
          })
          .map(([name, item]) => [name, keyPart(item)]),
      )
    );
  }
  if (isList(value)) {
    return 'list' + rowKey(value.elements);
  }
  if (isMap(value)) {
    return (
      'map' +
      JSON.stringify(value.entries.map((entry) => rowKey(entry)).sort())
    );
  }
  if (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    !Number.isSafeInteger(value)
  ) {
    return `n${BigInt(value)}`;
  }
  if (
    isDecimal(value) ||
    (typeof value === 'number' &&
      Number.isFinite(value) &&
      /e/i.test(String(value)))
  ) {
    const exact = isDecimal(value) ? value : decimal(String(value));
    return (
      'n' +
      formatDecimal(exact)
        .replace(/(\.\d*?)0+$/, '$1')
        .replace(/\.$/, '')
    );
  }
  return `n${String(value)}`;
}

export function rowKey(values: SqlRow): string {
  let key = '';
  for (const value of values) {
    const part = keyPart(value);
    key += `${part.length}:${part}`;
  }
  return key;
}

export type HashKey = string | number | bigint;

export function hashKey(value: SqlValue): HashKey {
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value)) {
      return value;
    }
    if (Number.isInteger(value)) {
      return BigInt(value);
    }
  }
  if (typeof value === 'bigint') {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value;
  }
  const key = keyPart(value);
  return isDecimal(value) && !key.includes('.')
    ? hashKey(BigInt(key.slice(1)))
    : key;
}

export function pairHashKey(left: SqlValue, right: SqlValue): HashKey {
  const a = hashKey(left),
    b = hashKey(right);
  const width = 2 ** 26;
  if (
    typeof a === 'number' &&
    typeof b === 'number' &&
    a >= -width &&
    a < width &&
    b >= -width / 2 &&
    b < width / 2
  ) {
    return a * width + b;
  }
  return rowKey([left, right]);
}
