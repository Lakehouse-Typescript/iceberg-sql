import {
  dayOfYear,
  isoDayOfWeek,
  isoWeekOfYear,
} from '../values/values-date.ts';
import type { dateParts, SqlDate } from '../values/values.ts';

export type ExtractDateField =
  | 'year'
  | 'month'
  | 'quarter'
  | 'day'
  | 'dow'
  | 'dayofweek'
  | 'isodow'
  | 'dayofweek_iso'
  | 'doy'
  | 'dayofyear'
  | 'week'
  | 'hour'
  | 'minute';

export function extractDatePart(
  parts: ReturnType<typeof dateParts>,
  field: ExtractDateField,
  source: SqlDate,
): number {
  switch (field) {
    case 'year':
      return parts.year;
    case 'month':
      return parts.month;
    case 'quarter':
      return Math.floor((parts.month - 1) / 3) + 1;
    case 'day':
      return parts.day;
    case 'dow':
    case 'dayofweek':
      return Number(((BigInt(source.day) + 4n) % 7n + 7n) % 7n) + 1;
    case 'isodow':
    case 'dayofweek_iso':
      return isoDayOfWeek(source);
    case 'doy':
    case 'dayofyear':
      return dayOfYear(source);
    case 'week':
      return isoWeekOfYear(source);
    case 'hour':
    case 'minute':
      return 0;
  }
}
