import { invalidArgument } from '../shared/errors.ts';
import {
  compare,
  comparisonCoercion,
  mergeTypes,
  promoteValue,
} from '../values/values.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import { isIntervalType } from '../values/interval.ts';
import type { ScalarCall } from './scalar-signature.ts';

export function greatestLeastCall(
  name: 'greatest' | 'least',
  args: readonly SqlType[],
): ScalarCall {
  if (args.length < 2) {
    throw invalidArgument(
      `${name.toUpperCase()} expects at least two arguments`,
    );
  }
  const coercion = comparisonCoercion(args);
  const type = coercion ?? args.reduce(mergeTypes, 'unknown');
  const direction = name === 'greatest' ? 1 : -1;
  if (type === 'map') {
    throw invalidArgument(
      `${name.toUpperCase()} expects orderable arguments`,
    );
  }
  return {
    type,
    evaluate(values) {
      let best: SqlValue = null;
      for (const input of values) {
        const value = coercion || isIntervalType(type)
          ? promoteValue(input, type)
          : input;
        if (
          value !== null &&
          (best === null || compare(value, best) * direction > 0)
        ) {
          best = value;
        }
      }
      return promoteValue(best, type);
    },
  };
}
