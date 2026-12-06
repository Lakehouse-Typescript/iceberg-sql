import { invalidArgument } from '../shared/errors.ts';
import { signed32Bits } from '../values/constants.ts';
import {
  exactInteger,
  isList,
  isMap,
  signedInteger,
} from '../values/values.ts';
import type { SqlType } from '../values/values.ts';
import {
  arity,
  integerArgumentTypes,
  requireType,
  strict,
} from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';

export function collectionLength(
  name: 'array_length' | 'cardinality',
  args: readonly SqlType[],
): ScalarCall {
  arity(name, args, name === 'array_length' ? 2 : 1);
  const collections = new Set<SqlType>(
    name === 'cardinality' ? ['list', 'map', 'unknown'] : ['list', 'unknown'],
  );
  requireType(name, [args[0] ?? 'unknown'], collections, 'array or map');
  if (name === 'array_length') {
    requireType(
      name,
      [args[1] ?? 'unknown'],
      integerArgumentTypes,
      'integer dimension',
    );
  }
  return strict('integer', ([value, dimension]) => {
    let length: number | undefined;
    if (value !== undefined && isList(value)) {
      length = value.elements.length;
    } else if (value !== undefined && name === 'cardinality' && isMap(value)) {
      length = value.entries.length;
    }
    if (length === undefined) {
      throw invalidArgument(`${name.toUpperCase()} expects a collection`);
    }
    if (name === 'array_length') {
      if (dimension === undefined) {
        throw invalidArgument('ARRAY_LENGTH expects an integer dimension');
      }
      const index = Number(
        signedInteger(exactInteger(dimension), signed32Bits),
      );
      if (index !== 1 || length === 0) {
        return null;
      }
    }
    return Number(signedInteger(BigInt(length), signed32Bits));
  });
}
