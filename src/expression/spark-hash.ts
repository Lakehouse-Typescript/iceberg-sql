import { md5 } from '@noble/hashes/legacy.js';
import { sha224, sha256, sha384, sha512 } from '@noble/hashes/sha2.js';
import { invalidArgument } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import {
  isDate, isDecimal, isInterval, isList, isMap, isStruct, isTimestamp,
} from '../values/values.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import { arity, requireType, strict } from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';
import { calendarInterval, isCalendarInterval } from '../values/interval.ts';

const encoder = new TextEncoder();
const c1 = 0xcc9e2d51;
const c2 = 0x1b873593;

function rotateLeft(value: number, bits: number): number {
  return (value << bits) | (value >>> (32 - bits));
}

function mixK1(value: number): number {
  return Math.imul(rotateLeft(Math.imul(value, c1), 15), c2);
}

function finish(value: number, length: number): number {
  let hash = value ^ length;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash | 0;
}

function murmur3(bytes: Uint8Array, seed: number): number {
  let hash = seed | 0;
  const whole = bytes.length - (bytes.length % 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 0; offset < whole; offset += 4) {
    hash ^= mixK1(view.getInt32(offset, true));
    hash = (rotateLeft(hash, 13) * 5 + 0xe6546b64) | 0;
  }
  for (let offset = whole; offset < bytes.length; offset++) {
    const byte = bytes[offset]!;
    hash ^= mixK1((byte << 24) >> 24);
    hash = (rotateLeft(hash, 13) * 5 + 0xe6546b64) | 0;
  }
  return finish(hash, bytes.length);
}

function intBytes(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setInt32(0, value | 0, true);
  return bytes;
}

function longBytes(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt.asUintN(64, value), true);
  return bytes;
}

function doubleBytes(value: number): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, value, true);
  return bytes;
}

function decimalBytes(value: bigint): Uint8Array {
  let width = 1;
  while (
    value < -(1n << BigInt(width * 8 - 1)) ||
    value >= (1n << BigInt(width * 8 - 1))
  ) {
    width++;
  }
  let encoded = BigInt.asUintN(width * 8, value);
  const bytes = new Uint8Array(width);
  for (let index = width - 1; index >= 0; index--) {
    bytes[index] = Number(encoded & 0xffn);
    encoded >>= 8n;
  }
  return bytes;
}

function floorDivide(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  return value % divisor < 0n ? quotient - 1n : quotient;
}

function hashValue(value: SqlValue, type: SqlType, seed: number): number {
  if (value === null) {return seed;}
  if (typeof value === 'boolean') {
    return murmur3(intBytes(value ? 1 : 0), seed);
  }
  if (typeof value === 'string') {return murmur3(encoder.encode(value), seed);}
  if (typeof value === 'number') {
    return type === 'double'
      ? murmur3(doubleBytes(value === 0 ? 0 : value), seed)
      : murmur3(intBytes(value), seed);
  }
  if (typeof value === 'bigint') {return murmur3(longBytes(value), seed);}
  if (isDate(value)) {return murmur3(intBytes(value.day), seed);}
  if (isTimestamp(value)) {
    const micros = floorDivide(value.epochNanoseconds, 1_000n);
    const nanosWithinMicro = Number(value.epochNanoseconds - micros * 1_000n);
    return murmur3(
      intBytes(nanosWithinMicro), murmur3(longBytes(micros), seed),
    );
  }
  if (isDecimal(value)) {
    return murmur3(
      value.coefficient > -1_000_000_000_000_000_000n &&
        value.coefficient < 1_000_000_000_000_000_000n
        ? longBytes(value.coefficient)
        : decimalBytes(value.coefficient),
      seed,
    );
  }
  if (isInterval(value)) {
    if (isCalendarInterval(value)) {
      return murmur3(
        intBytes(Number(value.months)),
        murmur3(
          intBytes(Number(value.days)),
          murmur3(longBytes(value.microseconds), seed),
        ),
      );
    }
    return calendarInterval(value.type)
      ? murmur3(intBytes(Number(value.value)), seed)
      : murmur3(longBytes(value.value), seed);
  }
  if (isList(value)) {
    return value.elements.reduce<number>(
      (hash, item) => hashValue(item, 'unknown', hash),
      seed,
    );
  }
  if (isStruct(value)) {
    return Object.values(value.fields).reduce<number>(
      (hash, item) => hashValue(item, 'unknown', hash),
      seed,
    );
  }
  if (isMap(value)) {
    let combined = 0;
    for (const [key, item] of value.entries) {
      combined = (
        combined +
        (hashValue(key, 'unknown', seed) ^ hashValue(item, 'unknown', seed))
      ) | 0;
    }
    return murmur3(intBytes(combined), seed);
  }
  if (value.kind === 'time') {
    return murmur3(longBytes(value.microseconds), seed);
  }
  if (value.kind === 'binary') {return murmur3(value.bytes, seed);}
  if (value.kind === 'variant') {
    return murmur3(Uint8Array.from([...value.metadata, ...value.value]), seed);
  }
  throw invalidArgument('HASH does not support this value');
}

function hexadecimal(bytes: Uint8Array): string {
  return Array.from(
    bytes, (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
}

function inputBytes(value: SqlValue): Uint8Array {
  if (typeof value === 'string') {return encoder.encode(value);}
  if (value !== null && typeof value === 'object' && value.kind === 'binary') {
    return value.bytes;
  }
  throw invalidArgument('Hash functions expect a string or binary value');
}

export function sparkHashCall(
  name: string,
  args: readonly SqlType[],
): ScalarCall | undefined {
  if (name === 'hash') {
    arity(name, args, 1);
    const type = args[0]!;
    return {
      type: 'integer',
      evaluate: (values) => values.reduce<number>(
        (seed, value) => hashValue(value, type, seed), 42,
      ),
    };
  }
  if (name === 'md5') {
    arity(name, args, 1);
    requireType(
      name, args, new Set(['string', 'binary', 'unknown']), 'string or binary',
    );
    return strict('string', ([value]) => {
      const input = requireValue(value, 'Missing hash input');
      return hexadecimal(md5(inputBytes(input)));
    });
  }
  if (name === 'sha2') {
    arity(name, args, 2);
    requireType(
      name,
      args.slice(0, 1),
      new Set(['string', 'binary', 'unknown']),
      'string or binary',
    );
    requireType(
      name,
      args.slice(1),
      new Set(['integer', 'bigint', 'unknown']),
      'integer bit length',
    );
    return strict('string', ([value, bits]) => {
      const bitValue = requireValue(bits, 'Missing hash bit length');
      const bitLength = Number(bitValue);
      const inputValue = requireValue(value, 'Missing hash input');
      const input = inputBytes(inputValue);
      let digest: Uint8Array | undefined;
      if (bitLength === 0 || bitLength === 256) {
        digest = sha256(input);
      } else if (bitLength === 224) {
        digest = sha224(input);
      } else if (bitLength === 384) {
        digest = sha384(input);
      } else if (bitLength === 512) {
        digest = sha512(input);
      }
      return digest ? hexadecimal(digest) : null;
    });
  }
  return undefined;
}
