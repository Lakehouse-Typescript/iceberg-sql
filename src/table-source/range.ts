import { rangeTableProvider } from 'spark-typescript/columnar';
import type { RuntimeTableProvider } from './source.ts';

export function rangeSource(args: readonly bigint[]): RuntimeTableProvider {
  const [first = 0n, second, step = 1n] = args;
  return rangeTableProvider(second === undefined ? 0n : first,
    second ?? first, step);
}
