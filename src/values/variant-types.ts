import { invalidArgument } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';

export const maxVariantDepth = 100;

export const variantType = Object.freeze({
  Null: 0,
  True: 1,
  False: 2,
  Int8: 3,
  Int16: 4,
  Int32: 5,
  Int64: 6,
  Double: 7,
  Decimal4: 8,
  Decimal8: 9,
  Decimal16: 10,
  Date: 11,
  TimestampTz: 12,
  Timestamp: 13,
  Float: 14,
  Binary: 15,
  String: 16,
  Time: 17,
  TimestampTzNanos: 18,
  TimestampNanos: 19,
  Uuid: 20,
  Object: 64,
  Array: 65,
});

export type VariantType = number;

export function readUnsigned(
  bytes: Uint8Array,
  offset: number,
  width: number,
): number {
  if (width < 1 || width > 4 || offset < 0 || offset + width > bytes.length) {
    throw invalidArgument('Invalid Iceberg Variant offset');
  }
  let value = 0;
  for (let index = width - 1; index >= 0; index--) {
    value = value * 256 + requireValue(
      bytes[offset + index], 'Missing Iceberg Variant byte',
    );
  }
  return value;
}

export function readSigned(
  bytes: Uint8Array,
  offset: number,
  width: number,
): bigint {
  if (width < 1 || offset < 0 || offset + width > bytes.length) {
    throw invalidArgument('Invalid Iceberg Variant scalar');
  }
  let value = 0n;
  for (let index = width - 1; index >= 0; index--) {
    value = (value << 8n) | BigInt(requireValue(
      bytes[offset + index], 'Missing Iceberg Variant byte',
    ));
  }
  const sign = 1n << BigInt(width * 8 - 1);
  return value & sign ? value - (1n << BigInt(width * 8)) : value;
}

export function writeUnsigned(
  bytes: Uint8Array,
  offset: number,
  width: number,
  value: number,
): void {
  if (!Number.isSafeInteger(value) || value < 0 || width < 1 || width > 4) {
    throw invalidArgument('Iceberg Variant value is too large');
  }
  let remaining = value;
  for (let index = 0; index < width; index++) {
    bytes[offset + index] = remaining % 256;
    remaining = Math.floor(remaining / 256);
  }
  if (remaining) {
    throw invalidArgument('Iceberg Variant value is too large');
  }
}

export function writeSigned(
  bytes: Uint8Array,
  offset: number,
  width: number,
  value: bigint,
): void {
  const bits = BigInt(width * 8);
  const limit = 1n << (bits - 1n);
  if (value < -limit || value >= limit) {
    throw invalidArgument('Iceberg Variant integer is outside its range');
  }
  let remaining = value < 0 ? (1n << bits) + value : value;
  for (let index = 0; index < width; index++) {
    bytes[offset + index] = Number(remaining & 255n);
    remaining >>= 8n;
  }
}

export function unsignedWidth(value: number): number {
  if (value <= 0xff) {return 1;}
  if (value <= 0xffff) {return 2;}
  if (value <= 0xffffff) {return 3;}
  if (value <= 0xffffffff) {return 4;}
  throw invalidArgument('Iceberg Variant value is too large');
}
