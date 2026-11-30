import { numericValueType } from './values-string.ts';
import {
  isDate,
  isDecimal,
  isInterval,
  isTimestamp,
} from './values-core.ts';
import type { SqlType, SqlValue } from './values-core.ts';

export function valueType(value: SqlValue): SqlType {
  if (value === null) {
    return 'unknown';
  }
  if (isDate(value)) {
    return 'date';
  }
  if (isTimestamp(value)) {
    return value.withTimeZone ? 'timestamptz' : 'timestamp';
  }
  if (isInterval(value)) {
    return value.type;
  }
  if (isDecimal(value)) {
    return 'decimal';
  }
  if (typeof value === 'object') {
    return value.kind;
  }
  if (typeof value === 'number') {
    return numericValueType(value);
  }
  if (typeof value === 'bigint') {
    return 'bigint';
  }
  if (typeof value === 'boolean') {
    return 'boolean';
  }
  return 'string';
}
