import {
  cooperativeYield,
  cooperativeYieldInterval,
  cooperativeYieldsEnabled,
} from '../runtime/cooperative.ts';
import type { ColumnVector } from '../table-source/source.ts';
import type { SqlRow, SqlValue } from '../values/values.ts';
import { requireValue } from '../shared/require-value.ts';

export function materializeColumnRow(
  vectors: readonly ColumnVector[],
  index: number,
): SqlRow {
  const row = new Array<SqlValue>(vectors.length);
  for (let column = 0; column < vectors.length; column++) {
    row[column] = requireValue(
      vectors[column], 'Missing column vector',
    ).get(index);
  }
  return row;
}

type Batch<Input> =
  | Iterable<Input, unknown, unknown>
  | AsyncIterable<Input, unknown, unknown>;

function isAsyncIterable<Input>(
  batch: Batch<Input>,
): batch is AsyncIterable<Input, unknown, unknown> {
  return Symbol.asyncIterator in batch;
}

export async function visitBatch<Input>(
  batch: Batch<Input>,
  visit: (row: Input) => void,
  signal: AbortSignal | undefined,
  startCount: number,
): Promise<number> {
  let count = startCount;
  if (isAsyncIterable(batch)) {
    for await (const row of batch) {
      visit(row);
      if (signal && ++count % cooperativeYieldInterval === 0) {
        if (cooperativeYieldsEnabled(signal)) {
          await cooperativeYield(signal);
        }
      }
    }
  } else {
    for (const row of batch) {
      visit(row);
      if (signal && ++count % cooperativeYieldInterval === 0) {
        if (cooperativeYieldsEnabled(signal)) {
          await cooperativeYield(signal);
        }
      }
    }
  }
  return count;
}

export async function* batchValues<Input>(
  batch: Batch<Input>,
): AsyncGenerator<Input, void, unknown> {
  if (isAsyncIterable(batch)) {
    for await (const value of batch) {
      yield value;
    }
  } else {
    for (const value of batch) {
      yield value;
    }
  }
}
