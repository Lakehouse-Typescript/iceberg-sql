import {
  microsecondsPerDay, minimumSigned64, nanosecondsPerDay, signed64Limit,
} from '../values/constants.ts';
import { castDate, isDate } from '../values/values.ts';
import type { SqlValue } from '../values/values.ts';
import type { ScopeColumn } from '../expression/expression.ts';
import type { Comparison } from './scan-literal.ts';
import type { TranslatedPredicate } from './scan-predicate.ts';

export function supportsDateCast(scope: ScopeColumn): boolean {
  return (scope.type === 'timestamp' || scope.type === 'timestamptz') &&
    ['timestamp', 'timestamptz', 'timestamp_ns', 'timestamptz_ns']
      .includes(scope.icebergType ?? '');
}

export function dateCastComparison(
  scope: ScopeColumn,
  value: SqlValue,
  op: Comparison,
): TranslatedPredicate | undefined {
  if (!supportsDateCast(scope)) {
    return;
  }
  const day = typeof value === 'string' ? castDate(value) : value;
  if (!isDate(day)) {
    return;
  }
  const unitsPerDay = scope.icebergType?.endsWith('_ns')
    ? nanosecondsPerDay
    : microsecondsPerDay;
  const start = BigInt(day.day) * unitsPerDay;
  const end = start + unitsPerDay;
  if (start < minimumSigned64 || end >= signed64Limit) {
    return;
  }
  const column: [string] = [scope.name];
  switch (op) {
    case 'eq':
      return { op: 'and', predicates: [
        { op: 'gte', column, value: start },
        { op: 'lt', column, value: end },
      ] };
    case 'neq':
      return { op: 'or', predicates: [
        { op: 'lt', column, value: start },
        { op: 'gte', column, value: end },
      ] };
    case 'lt':
    case 'gte':
      return { op, column, value: start };
    case 'lte':
      return { op: 'lt', column, value: end };
    case 'gt':
      return { op: 'gte', column, value: end };
  }
}
