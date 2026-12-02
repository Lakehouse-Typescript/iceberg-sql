import { invalidArgument } from '../shared/errors.ts';
import type { SqlType } from '../values/values.ts';

export function requireBooleanType(
  type: SqlType,
  allowString = false,
): void {
  if (
    type !== 'boolean' && type !== 'unknown' &&
    !(allowString && type === 'string')
  ) {
    throw invalidArgument(`Expected a boolean expression, received ${type}`);
  }
}
