import { invalidArgument } from '../shared/errors.ts';
import type { SqlVariant, SqlValue } from './values.ts';
import { orderedStruct } from './struct-order.ts';
import {
  maxVariantDepth,
  readUnsigned,
} from './variant-types.ts';
import {
  decodeVariantPrimitive,
  decodeVariantUtf8,
} from './variant-primitive.ts';
import type { VariantPathSegment } from './variant-path.ts';

export { jsonDecimalParts, parseJsonDocument } from './variant-json.ts';
export { encodeJsonVariant } from './variant-encode.ts';
export { parseJsonPath } from './variant-path.ts';
export type { VariantPathSegment } from './variant-path.ts';

const primitive = decodeVariantPrimitive;

function dictionary(metadata: Uint8Array): readonly string[] {
  const header = metadata[0];
  if (header === undefined || (header & 15) !== 1) {
    throw invalidArgument('Unsupported Iceberg Variant metadata version');
  }
  const width = (header >>> 6) + 1;
  if (metadata.length < 1 + 2 * width) {
    throw invalidArgument('Truncated Iceberg Variant dictionary');
  }
  const count = readUnsigned(metadata, 1, width);
  const start = 1 + (count + 2) * width;
  if (
    start > metadata.length ||
    readUnsigned(metadata, 1 + width, width) !== 0
  ) {
    throw invalidArgument('Invalid Iceberg Variant dictionary');
  }
  const names: string[] = [];
  let offset = 0;
  for (let index = 0; index < count; index++) {
    const end = readUnsigned(metadata, 1 + (index + 2) * width, width);
    if (end < offset || start + end > metadata.length) {
      throw invalidArgument('Invalid Iceberg Variant dictionary offset');
    }
    names.push(
      decodeVariantUtf8(metadata.subarray(start + offset, start + end)),
    );
    offset = end;
  }
  if (start + offset !== metadata.length) {
    throw invalidArgument('Invalid Iceberg Variant dictionary size');
  }
  return names;
}

function objectMembers(
  value: Uint8Array,
  names: readonly string[],
): Map<string, Uint8Array> {
  const header = value[0];
  if (header === undefined) {
    throw invalidArgument('Truncated Iceberg Variant object');
  }
  const countWidth = header & 64 ? 4 : 1;
  const offsetWidth = ((header >>> 2) & 3) + 1;
  const idWidth = ((header >>> 4) & 3) + 1;
  if (value.length < 1 + countWidth + offsetWidth) {
    throw invalidArgument('Truncated Iceberg Variant object');
  }
  const count = readUnsigned(value, 1, countWidth);
  const offsets = 1 + countWidth + count * idWidth;
  const start = offsets + (count + 1) * offsetWidth;
  if (
    start > value.length || (count === 0 && start !== value.length) ||
    readUnsigned(value, offsets + count * offsetWidth, offsetWidth) !==
      value.length - start
  ) {
    throw invalidArgument('Invalid Iceberg Variant object size');
  }
  const fields = Array.from({ length: count }, (_, index) => {
    const id = readUnsigned(value, 1 + countWidth + index * idWidth, idWidth);
    const offset = readUnsigned(
      value,
      offsets + index * offsetWidth,
      offsetWidth,
    );
    const name = names[id];
    if (name === undefined) {
      throw invalidArgument('Invalid Iceberg Variant object field ID');
    }
    return { name, offset };
  }).sort((left, right) => left.offset - right.offset);
  if (fields[0] && fields[0].offset !== 0) {
    throw invalidArgument('Invalid Iceberg Variant object offset');
  }
  const result = new Map<string, Uint8Array>();
  for (const [index, field] of fields.entries()) {
    const next = fields[index + 1]?.offset ?? value.length - start;
    if (
      next <= field.offset || start + next > value.length ||
      result.has(field.name)
    ) {
      throw invalidArgument('Invalid Iceberg Variant object member');
    }
    result.set(field.name, value.subarray(start + field.offset, start + next));
  }
  return result;
}

function arrayItems(value: Uint8Array): readonly Uint8Array[] {
  const header = value[0];
  if (header === undefined) {
    throw invalidArgument('Truncated Iceberg Variant array');
  }
  const countWidth = header & 16 ? 4 : 1;
  const offsetWidth = ((header >>> 2) & 3) + 1;
  if (value.length < 1 + countWidth + offsetWidth) {
    throw invalidArgument('Truncated Iceberg Variant array');
  }
  const count = readUnsigned(value, 1, countWidth);
  const offsets = 1 + countWidth;
  const start = offsets + (count + 1) * offsetWidth;
  const length = value.length - start;
  if (
    length < 0 || readUnsigned(value, offsets, offsetWidth) !== 0 ||
    readUnsigned(value, offsets + count * offsetWidth, offsetWidth) !== length
  ) {
    throw invalidArgument('Invalid Iceberg Variant array offsets');
  }
  const items: Uint8Array[] = [];
  let offset = 0;
  for (let index = 1; index <= count; index++) {
    const end = readUnsigned(value, offsets + index * offsetWidth, offsetWidth);
    if (end <= offset || end > length) {
      throw invalidArgument('Invalid Iceberg Variant array element');
    }
    items.push(value.subarray(start + offset, start + end));
    offset = end;
  }
  return items;
}

export function variantObjectMembers(input: SqlVariant, value: Uint8Array) {
  return objectMembers(value, dictionary(input.metadata));
}

export function variantArrayItems(value: Uint8Array) {
  return arrayItems(value);
}

function getArrayItem(
  value: Uint8Array,
  wanted: number,
): Uint8Array | undefined {
  if (!Number.isSafeInteger(wanted) || wanted < 0) {return;}
  return arrayItems(value)[wanted];
}

export function variantAtPath(
  input: SqlVariant,
  path: readonly VariantPathSegment[],
): SqlVariant | undefined {
  const names = dictionary(input.metadata);
  let value = input.value;
  for (const segment of path) {
    const tag = value[0];
    if (typeof segment === 'string') {
      if (tag === undefined || (tag & 3) !== 2) {return;}
      value = objectMembers(value, names).get(segment) ?? new Uint8Array();
      if (!value.length) {return;}
    } else {
      if (tag === undefined || (tag & 3) !== 3) {return;}
      const item = getArrayItem(value, segment);
      if (!item) {return;}
      value = item;
    }
  }
  return { kind: 'variant', metadata: input.metadata, value };
}

export function decodeVariantValue(
  input: SqlVariant,
  value = input.value,
  depth = 0,
): SqlValue {
  let names: readonly string[] | undefined;
  function decode(bytes: Uint8Array, level: number): SqlValue {
    if (level > maxVariantDepth) {
      throw invalidArgument('Iceberg Variant is too deeply nested');
    }
    const header = bytes[0];
    if (header === undefined) {
      throw invalidArgument('Missing Iceberg Variant value');
    }
    if ((header & 3) === 2) {
      names ??= dictionary(input.metadata);
      const members = objectMembers(bytes, names);
      return orderedStruct([...members].map(([name, member]) => [
        name,
        decode(member, level + 1),
      ]));
    }
    if ((header & 3) === 3) {
      return {
        kind: 'list',
        elements: arrayItems(bytes).map((item) =>
          decode(item, level + 1),
        ),
      };
    }
    return primitive(bytes);
  }
  return decode(value, depth);
}

