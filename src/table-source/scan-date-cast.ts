import { timestampDayRange } from 'spark-typescript/execution';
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
  return timestampDayRange(
    scope.name, day.day, scope.icebergType?.endsWith('_ns') ? 'ns' : 'us', op,
  );
}
