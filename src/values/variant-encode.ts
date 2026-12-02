import { invalidArgument } from '../shared/errors.ts';
import type { SqlVariant } from './values.ts';
import {
  maxVariantDepth,
  variantType,
  unsignedWidth,
  writeSigned,
  writeUnsigned,
} from './variant-types.ts';
import type { VariantType } from './variant-types.ts';
import {
  isVariantDecimal,
  jsonDecimalBrand,
  parseJsonDocument,
} from './variant-json.ts';
import type { VariantDecimal } from './variant-json.ts';

interface VariantMember {
  readonly name: string;
  readonly id: number;
  readonly value: Uint8Array;
}

function encodeInteger(value: bigint, tag: VariantType): Uint8Array {
  let width = 8;
  if (tag === variantType.Int8) {width = 1;}
  else if (tag === variantType.Int16) {width = 2;}
  else if (tag === variantType.Int32) {width = 4;}
  const result = new Uint8Array(width + 1);
  result[0] = tag << 2;
  writeSigned(result, 1, width, value);
  return result;
}

function encodeDecimal(value: VariantDecimal): Uint8Array {
  const digits = (value.unscaled < 0n ? -value.unscaled : value.unscaled)
    .toString().length;
  let tag: VariantType = variantType.Decimal16;
  let width = 16;
  if (digits <= 9) {
    tag = variantType.Decimal4;
    width = 4;
  } else if (digits <= 18) {
    tag = variantType.Decimal8;
    width = 8;
  }
  const result = new Uint8Array(width + 2);
  result[0] = tag << 2;
  result[1] = value.scale;
  writeSigned(result, 2, width, value.unscaled);
  return result;
}

function encodeString(value: string): Uint8Array {
  const content = new TextEncoder().encode(value);
  if (content.length < 64) {
    const result = new Uint8Array(content.length + 1);
    result[0] = (content.length << 2) | 1;
    result.set(content, 1);
    return result;
  }
  const result = new Uint8Array(content.length + 5);
  result[0] = variantType.String << 2;
  writeUnsigned(result, 1, 4, content.length);
  result.set(content, 5);
  return result;
}

function encodeContainer(
  values: readonly Uint8Array[],
  ids?: readonly number[],
): Uint8Array {
  const size = values.reduce((sum, value) => sum + value.length, 0);
  const offsetWidth = unsignedWidth(size);
  const idWidth = ids ? unsignedWidth(Math.max(0, ...ids)) : 0;
  const countWidth = values.length > 255 ? 4 : 1;
  const layout = (offsetWidth - 1) | (idWidth ? (idWidth - 1) << 2 : 0);
  let large = 0;
  if (countWidth === 4) {large = ids ? 16 : 4;}
  const offsetStart = 1 + countWidth + values.length * idWidth;
  const valueStart = offsetStart + (values.length + 1) * offsetWidth;
  const result = new Uint8Array(valueStart + size);
  result[0] = ((layout | large) << 2) | (ids ? 2 : 3);
  writeUnsigned(result, 1, countWidth, values.length);
  let cursor = 0;
  for (const [index, value] of values.entries()) {
    if (ids) {
      writeUnsigned(
        result,
        1 + countWidth + index * idWidth,
        idWidth,
        ids[index] ?? 0,
      );
    }
    writeUnsigned(
      result, offsetStart + index * offsetWidth, offsetWidth, cursor,
    );
    result.set(value, valueStart + cursor);
    cursor += value.length;
  }
  writeUnsigned(
    result,
    offsetStart + values.length * offsetWidth,
    offsetWidth,
    size,
  );
  return result;
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) {return difference;}
  }
  return left.length - right.length;
}

function encodeDictionary(names: readonly string[]): Uint8Array {
  const encoded = names.map((name) => new TextEncoder().encode(name));
  const size = encoded.reduce((sum, value) => sum + value.length, 0);
  const width = unsignedWidth(Math.max(names.length, size));
  const start = 1 + (names.length + 2) * width;
  const result = new Uint8Array(start + size);
  writeUnsigned(result, 1, width, names.length);
  let offset = 0;
  let sorted = true;
  let previous: Uint8Array | undefined;
  for (const [index, name] of encoded.entries()) {
    writeUnsigned(result, 1 + (index + 1) * width, width, offset);
    result.set(name, start + offset);
    if (previous && compareBytes(previous, name) >= 0) {sorted = false;}
    previous = name;
    offset += name.length;
  }
  writeUnsigned(result, 1 + (names.length + 1) * width, width, size);
  result[0] = 1 | (sorted ? 16 : 0) | ((width - 1) << 6);
  return result;
}

function encodeValue(
  input: unknown,
  names: Map<string, number>,
  active: Set<object>,
  depth: number,
): Uint8Array {
  if (depth > maxVariantDepth) {
    throw invalidArgument('JSON value is too deeply nested');
  }
  if (input === null) {return Uint8Array.of(0);}
  if (typeof input === 'boolean') {return Uint8Array.of(input ? 4 : 8);}
  if (typeof input === 'string') {return encodeString(input);}
  if (typeof input === 'number') {
    if (Number.isSafeInteger(input)) {
      if (input >= -128 && input <= 127) {
        return encodeInteger(BigInt(input), variantType.Int8);
      }
      if (input >= -32768 && input <= 32767) {
        return encodeInteger(BigInt(input), variantType.Int16);
      }
      if (input >= -2147483648 && input <= 2147483647) {
        return encodeInteger(BigInt(input), variantType.Int32);
      }
      return encodeInteger(BigInt(input), variantType.Int64);
    }
    const result = new Uint8Array(9);
    result[0] = variantType.Double << 2;
    new DataView(result.buffer).setFloat64(1, input, true);
    return result;
  }
  if (typeof input === 'bigint') {
    if (input >= -(1n << 63n) && input < (1n << 63n)) {
      return encodeInteger(input, variantType.Int64);
    }
    return encodeDecimal({
      [jsonDecimalBrand]: true,
      unscaled: input,
      scale: 0,
    });
  }
  if (isVariantDecimal(input)) {return encodeDecimal(input);}
  if (typeof input !== 'object') {
    throw invalidArgument('Unsupported JSON value');
  }
  if (active.has(input)) {throw invalidArgument('Cyclic JSON value');}
  active.add(input);
  try {
    if (Array.isArray(input)) {
      const values: readonly unknown[] = input;
      return encodeContainer(values.map((item) =>
        encodeValue(item, names, active, depth + 1),
      ));
    }
    const prototype: unknown = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) {
      throw invalidArgument('JSON object must be a plain object');
    }
    const members: VariantMember[] = [];
    const entries: readonly (readonly [string, unknown])[] =
      Object.entries(input);
    for (const [name, value] of entries) {
      let id = names.get(name);
      if (id === undefined) {
        id = names.size;
        names.set(name, id);
      }
      members.push({
        name,
        id,
        value: encodeValue(value, names, active, depth + 1),
      });
    }
    const encoder = new TextEncoder();
    members.sort((left, right) =>
      compareBytes(encoder.encode(left.name), encoder.encode(right.name))
    );
    return encodeContainer(
      members.map(({ value }) => value),
      members.map(({ id }) => id),
    );
  } finally {
    active.delete(input);
  }
}

export function encodeJsonVariant(text: string): SqlVariant {
  let parsed: unknown;
  try {
    parsed = parseJsonDocument(text);
  } catch (error) {
    throw invalidArgument('PARSE_JSON expects a valid JSON value', {
      cause: error,
    });
  }
  const names = new Map<string, number>();
  const value = encodeValue(parsed, names, new Set<object>(), 0);
  return {
    kind: 'variant',
    metadata: encodeDictionary([...names.keys()]),
    value,
  };
}
