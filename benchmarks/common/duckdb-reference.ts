import assert from 'node:assert/strict';
import { formatDecimal } from '../../src/index.ts';
import type { Decimal } from '../../src/index.ts';

export function compareDuckDbFloat(
  actual: number | bigint | Decimal,
  expected: number,
  at: string,
): void {
  const text = typeof actual === 'object' ? formatDecimal(actual) : actual;
  const numeric = Number(text);
  if (Object.is(numeric, expected) || numeric === expected) {
    return;
  }
  const rounding = typeof actual === 'object' ? 0.5 * 10 ** -actual.scale : 0;
  const tolerance = rounding + 1e-12 * Math.max(1, Math.abs(expected));
  assert(
    Number.isFinite(numeric) && Number.isFinite(expected) &&
    Math.abs(numeric - expected) <= tolerance,
    `${at}: ${text} differs from ${expected}`,
  );
}
