import { bytesToHex } from '../shared/bytes.ts';
import { invalidArgument } from '../shared/errors.ts';
import {
  checkStringLength, defaultMaxStringLength,
} from '../runtime/limits.ts';
import { binary } from '../values/values.ts';
import type { SqlType } from '../values/values.ts';
import { arity, requireType, strict } from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';

const hexTypes = new Set<SqlType>([
  'binary', 'string', 'integer', 'bigint', 'unknown',
]);
const textTypes = new Set<SqlType>(['string', 'unknown']);
const encoder = new TextEncoder();

export function decodeHex(text: string): Uint8Array | undefined {
  if (!/^[0-9a-f]*$/iu.test(text)) {
    return;
  }
  const hex = text.length % 2 ? `0${text}` : text;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function hexScalar(
  name: string,
  args: readonly SqlType[],
  maximum = defaultMaxStringLength,
): ScalarCall | undefined {
  if (name !== 'hex' && name !== 'unhex') {
    return;
  }
  arity(name, args, 1);
  requireType(name, args, name === 'hex' ? hexTypes : textTypes, 'hex input');
  if (name === 'unhex') {
    return strict('binary', ([value]) => {
      if (typeof value !== 'string') {
        throw invalidArgument('UNHEX expects a string');
      }
      const bytes = decodeHex(value);
      return bytes ? binary(bytes) : null;
    });
  }
  return strict('string', ([value]) => {
    if (typeof value === 'number' || typeof value === 'bigint') {
      const hex = BigInt.asUintN(64, BigInt(value)).toString(16).toUpperCase();
      checkStringLength(hex.length, maximum, name);
      return hex;
    }
    if (typeof value === 'string' ||
      (typeof value === 'object' && value.kind === 'binary')) {
      const bytes = typeof value === 'string'
        ? encoder.encode(value) : value.bytes;
      checkStringLength(bytes.length * 2, maximum, name);
      return bytesToHex(bytes).toUpperCase();
    }
    throw invalidArgument('HEX expects binary, string, or integer input');
  });
}
