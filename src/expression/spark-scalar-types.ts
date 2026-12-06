import type { SqlType } from '../values/values.ts';

export const sparkNumericTypes: ReadonlySet<SqlType> = new Set([
  'integer',
  'bigint',
  'decimal',
  'double',
  'string',
  'unknown',
]);

export const sparkIntegerTypes: ReadonlySet<SqlType> = new Set([
  'integer',
  'bigint',
  'string',
  'unknown',
]);
