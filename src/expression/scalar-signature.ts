import { invalidArgument } from '../shared/errors.ts';
import type { SqlType, SqlValue } from '../values/values.ts';

export const dateTimeInputTypes: ReadonlySet<SqlType> = new Set([
  'date',
  'timestamp',
  'timestamptz',
  'string',
  'unknown',
]);
export const stringArgumentTypes: ReadonlySet<SqlType> = new Set([
  'string',
  'unknown',
]);
export const integerArgumentTypes: ReadonlySet<SqlType> = new Set([
  'integer',
  'bigint',
  'unknown',
]);
export const numericArgumentTypes: ReadonlySet<SqlType> = new Set([
  'integer',
  'bigint',
  'decimal',
  'double',
  'unknown',
]);

export interface ScalarCall {
  readonly type: SqlType;
  evaluate(values: readonly SqlValue[]): SqlValue;
}

export function arity(
  name: string,
  args: readonly SqlType[],
  minimum: number,
  maximum = minimum,
): void {
  if (args.length < minimum || args.length > maximum) {
    const count = minimum === maximum ? minimum : `${minimum} to ${maximum}`;
    throw invalidArgument(`${name.toUpperCase()} expects ${count} arguments`);
  }
}

export function requireType(
  name: string,
  args: readonly SqlType[],
  set: ReadonlySet<SqlType>,
  expected: string,
): void {
  if (args.some((type) => !set.has(type))) {
    throw invalidArgument(
      `${name.toUpperCase()} expects ${expected} arguments`,
    );
  }
}

export function strict(
  type: SqlType,
  evaluate: (values: readonly Exclude<SqlValue, null>[]) => SqlValue,
): ScalarCall {
  return {
    type,
    evaluate: (values) =>
      values.every((value) => value !== null) ? evaluate(values) : null,
  };
}
