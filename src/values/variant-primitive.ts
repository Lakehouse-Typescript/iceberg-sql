import { invalidArgument } from '../shared/errors.ts';
import { bytesToHex } from '../shared/bytes.ts';
import type { SqlValue } from './values.ts';
import { binary, date, decimal, time } from './values.ts';
import { readSigned, variantType } from './variant-types.ts';
import { timestamp } from './timestamp.ts';

type PrimitiveDecoder = (
  bytes: Uint8Array,
  view: DataView,
  type: number,
) => SqlValue;

const variantUtf8 = new TextDecoder('utf-8', {
  fatal: true,
  ignoreBOM: true,
});

export function decodeVariantUtf8(bytes: Uint8Array): string {
  try {
    return variantUtf8.decode(bytes);
  } catch (error) {
    throw invalidArgument('Invalid UTF-8 in Iceberg Variant', { cause: error });
  }
}

function fixedValue(
  bytes: Uint8Array,
  length: number,
  message: string,
  read: () => SqlValue,
): SqlValue {
  if (bytes.length !== length) {throw invalidArgument(message);}
  return read();
}

function decimalValue(bytes: Uint8Array, type: number): SqlValue {
  let width = 16;
  if (type === variantType.Decimal4) {width = 4;}
  else if (type === variantType.Decimal8) {width = 8;}
  if (bytes.length !== width + 2) {
    throw invalidArgument('Invalid Variant decimal');
  }
  const scale = bytes[1];
  if (scale === undefined || scale > 38) {
    throw invalidArgument('Invalid Variant decimal scale');
  }
  return decimal(readSigned(bytes, 2, width), scale);
}

function variableValue(
  bytes: Uint8Array,
  view: DataView,
  type: number,
): SqlValue {
  if (bytes.length < 5) {
    throw invalidArgument('Invalid Variant variable value');
  }
  const length = view.getUint32(1, true);
  if (bytes.length !== length + 5) {
    throw invalidArgument('Invalid Variant variable value size');
  }
  const raw = bytes.subarray(5);
  return type === variantType.String ? decodeVariantUtf8(raw) : binary(raw);
}

function timestampValue(
  bytes: Uint8Array,
  view: DataView,
  type: number,
): SqlValue {
  if (bytes.length !== 9) {
    throw invalidArgument('Invalid Variant timestamp');
  }
  const nanoseconds = type === variantType.TimestampTzNanos ||
    type === variantType.TimestampNanos;
  const zoned = type === variantType.TimestampTz ||
    type === variantType.TimestampTzNanos;
  const value = view.getBigInt64(1, true);
  return timestamp(nanoseconds ? value : value * 1_000n, zoned);
}

function uuidValue(bytes: Uint8Array): string {
  if (bytes.length !== 17) {throw invalidArgument('Invalid Variant UUID');}
  const hex = bytesToHex(bytes.subarray(1));
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

const primitiveDecoders: Readonly<Record<number, PrimitiveDecoder>> = {
  [variantType.Null]: (bytes) =>
    fixedValue(bytes, 1, 'Invalid Variant null', () => null),
  [variantType.True]: (bytes) =>
    fixedValue(bytes, 1, 'Invalid Variant boolean', () => true),
  [variantType.False]: (bytes) =>
    fixedValue(bytes, 1, 'Invalid Variant boolean', () => false),
  [variantType.Int8]: (bytes, view) =>
    fixedValue(bytes, 2, 'Invalid Variant integer', () => view.getInt8(1)),
  [variantType.Int16]: (bytes, view) =>
    fixedValue(
      bytes, 3, 'Invalid Variant integer', () => view.getInt16(1, true),
    ),
  [variantType.Int32]: (bytes, view) =>
    fixedValue(
      bytes, 5, 'Invalid Variant integer', () => view.getInt32(1, true),
    ),
  [variantType.Int64]: (bytes, view) =>
    fixedValue(
      bytes, 9, 'Invalid Variant integer', () => view.getBigInt64(1, true),
    ),
  [variantType.Double]: (bytes, view) =>
    fixedValue(
      bytes, 9, 'Invalid Variant double', () => view.getFloat64(1, true),
    ),
  [variantType.Float]: (bytes, view) =>
    fixedValue(
      bytes, 5, 'Invalid Variant float', () => view.getFloat32(1, true),
    ),
  [variantType.Decimal4]: (bytes, _view, type) => decimalValue(bytes, type),
  [variantType.Decimal8]: (bytes, _view, type) => decimalValue(bytes, type),
  [variantType.Decimal16]: (bytes, _view, type) => decimalValue(bytes, type),
  [variantType.Date]: (bytes, view) =>
    fixedValue(
      bytes, 5, 'Invalid Variant date', () => date(view.getInt32(1, true)),
    ),
  [variantType.TimestampTz]: timestampValue,
  [variantType.Timestamp]: timestampValue,
  [variantType.TimestampTzNanos]: timestampValue,
  [variantType.TimestampNanos]: timestampValue,
  [variantType.Time]: (bytes, view) =>
    fixedValue(
      bytes, 9, 'Invalid Variant time', () => time(view.getBigInt64(1, true)),
    ),
  [variantType.String]: variableValue,
  [variantType.Binary]: variableValue,
  [variantType.Uuid]: (bytes) => uuidValue(bytes),
};

export function decodeVariantPrimitive(bytes: Uint8Array): SqlValue {
  const header = bytes[0];
  if (header === undefined) {
    throw invalidArgument('Missing Iceberg Variant value');
  }
  const kind = header & 3;
  if (kind === 1) {
    const length = header >>> 2;
    if (length + 1 !== bytes.length) {
      throw invalidArgument('Invalid Variant string');
    }
    return decodeVariantUtf8(bytes.subarray(1));
  }
  if (kind !== 0) {
    throw invalidArgument('Expected a primitive Iceberg Variant value');
  }
  const type = header >>> 2;
  const decode = primitiveDecoders[type];
  if (!decode) {
    throw invalidArgument(`Unsupported Iceberg Variant type ${type}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return decode(bytes, view, type);
}
