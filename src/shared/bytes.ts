import { requireValue } from './require-value.ts';
import { zeroPad } from './format.ts';

export function compareBytes(
  left: Uint8Array,
  right: Uint8Array,
  missingByte: string,
): number {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const difference = requireValue(left[index], missingByte) -
      requireValue(right[index], missingByte);
    if (difference) {
      return difference;
    }
  }
  return left.length - right.length;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(
    bytes,
    (byte) => zeroPad(byte.toString(16), 2),
  ).join('');
}
