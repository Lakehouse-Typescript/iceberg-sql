import { sqlString } from '../values/values-core.ts';
import type { SqlType, SqlValue } from '../values/values-core.ts';
import {
  sparkDoubleString,
  sparkFloatString,
} from '../values/values-string.ts';

export const sparkTextTypes: ReadonlySet<SqlType> = new Set<SqlType>([
  'string', 'integer', 'bigint', 'decimal', 'double', 'boolean',
  'date', 'timestamp', 'timestamptz', 'unknown',
]);

export function sparkTextValue(
  value: Exclude<SqlValue, null>,
  type: SqlType | undefined,
  float?: boolean,
): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' && type === 'double') {
    return float ? sparkFloatString(value) : sparkDoubleString(value);
  }
  return sqlString(value);
}
