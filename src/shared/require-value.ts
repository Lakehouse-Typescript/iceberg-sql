import { SqlError } from './errors.ts';
import type { SqlErrorCode } from './errors.ts';

export function requireValue<T>(
  value: T | undefined,
  message: string,
  code: SqlErrorCode = 'INTERNAL_ERROR',
): T {
  if (value === undefined) {
    throw new SqlError(code, message);
  }
  return value;
}

export function requireBigint(
  value: unknown,
  message = 'Expected a bigint',
  code: SqlErrorCode = 'INTERNAL_ERROR',
): bigint {
  if (typeof value !== 'bigint') {
    throw new SqlError(code, message);
  }
  return value;
}
