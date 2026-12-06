import { invalidArgument } from '../../shared/errors.ts';
import { requireValue } from '../../shared/require-value.ts';
import type { ComparisonOp } from '../../parser/ast.ts';
import {
  compare,
  equal,
  promoteValue,
} from '../../values/values.ts';
import type {
  ComparisonCoercion,
  SqlValue,
} from '../../values/values.ts';

export function compareSubqueryValues(
  operator: ComparisonOp | undefined,
  rawLeft: SqlValue,
  rawRight: SqlValue,
  coercion: ComparisonCoercion | undefined,
  missingValueMessage = 'Missing comparison value',
): boolean | null {
  if (rawLeft === null || rawRight === null) {
    return null;
  }
  const left = coercion === undefined
    ? rawLeft
    : requireValue(
      promoteValue(rawLeft, coercion),
      missingValueMessage,
    );
  const right = coercion === undefined
    ? rawRight
    : requireValue(
      promoteValue(rawRight, coercion),
      missingValueMessage,
    );
  const op = operator ?? '=';
  if (op === '=') {
    return equal(left, right);
  }
  if (op === '!=') {
    return !equal(left, right);
  }
  const order = compare(left, right);
  switch (op) {
    case '<': return order < 0;
    case '<=': return order <= 0;
    case '>': return order > 0;
    case '>=': return order >= 0;
    default: throw invalidArgument(`Unsupported quantified comparison: ${op}`);
  }
}
