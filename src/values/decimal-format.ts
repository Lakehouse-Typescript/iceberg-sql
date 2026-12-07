import type { Decimal } from './values-core.ts';
import { zeroPad } from '../shared/format.ts';

export function formatScaledInteger(
  coefficient: bigint,
  scale: number,
): string {
  const negative = coefficient < 0n;
  const absolute = negative ? -coefficient : coefficient;
  const digits = zeroPad(absolute, scale + 1);
  const magnitude = scale === 0
    ? digits
    : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return negative ? `-${magnitude}` : magnitude;
}

export function formatDecimal(value: Decimal): string {
  return formatScaledInteger(value.coefficient, value.scale);
}
