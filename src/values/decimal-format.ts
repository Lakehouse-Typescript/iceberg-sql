import type { Decimal } from './values-core.ts';

export function formatDecimal(value: Decimal): string {
  const negative = value.coefficient < 0n;
  const absolute = negative ? -value.coefficient : value.coefficient;
  const digits = String(absolute).padStart(value.scale + 1, '0');
  const magnitude =
    value.scale === 0
      ? digits
      : `${digits.slice(0, -value.scale)}.${digits.slice(-value.scale)}`;
  return negative ? `-${magnitude}` : magnitude;
}
