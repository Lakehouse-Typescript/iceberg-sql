import assert from 'node:assert/strict';

export function median(values: readonly number[]): number {
  return medianSorted(values.toSorted((left, right) => left - right));
}

export function medianSorted(sorted: readonly number[]): number {
  const lower = sorted[Math.floor((sorted.length - 1) / 2)];
  const upper = sorted[Math.floor(sorted.length / 2)];
  assert(lower !== undefined && upper !== undefined);
  return (lower + upper) / 2;
}
