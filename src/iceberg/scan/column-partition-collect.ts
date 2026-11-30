import { SqlError } from '../../shared/errors.ts';
import { maximumSigned64, minimumSigned64 } from '../../values/constants.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import {
  maxCollectedPartitionBytes, maxCollectedPartitionRows,
} from './scan-policy.ts';
import type { IcebergColumnBatch } from '../../table-source/source.ts';

async function countRows(
  input: AsyncIterable<IcebergColumnBatch, unknown, unknown>,
): Promise<bigint> {
  let count = 0n;
  for await (const batch of input) {
    count += BigInt(batch.rowCount);
  }
  return count;
}

function packed(
  values: ArrayLike<unknown>,
): { values: ArrayLike<unknown>; bytes: number } | undefined {
  let numbers = true;
  let longs = true;
  let bytes = 0;
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    numbers &&= typeof value === 'number';
    longs &&=
      typeof value === 'bigint' &&
      value >= minimumSigned64 &&
      value <= maximumSigned64;
    if (typeof value === 'string') {
      bytes +=
        memoryEstimateBytes.typedArrayView +
        value.length * memoryEstimateBytes.utf16CodeUnit;
    } else if (
      value === null ||
      typeof value === 'boolean' ||
      typeof value === 'number' ||
      typeof value === 'bigint'
    ) {
      bytes += memoryEstimateBytes.typedArrayView;
    } else {
      return;
    }
  }
  if (numbers) {
    return {
      values: Float64Array.from(values, (value) => {
        if (typeof value !== 'number') {
          throw new SqlError(
            'INTERNAL_ERROR',
            'Expected a number in the packed column',
          );
        }
        return value;
      }),
      bytes: values.length * memoryEstimateBytes.float64Element,
    };
  }
  if (longs) {
    return {
      values: BigInt64Array.from(values, (value) => {
        if (typeof value !== 'bigint') {
          throw new SqlError(
            'INTERNAL_ERROR',
            'Expected a bigint in the packed column',
          );
        }
        return value;
      }),
      bytes: values.length * memoryEstimateBytes.int64Element,
    };
  }
  return { values, bytes };
}

export async function run(
  input: AsyncIterable<IcebergColumnBatch, unknown, unknown>,
  operation?: 'count',
): Promise<IcebergColumnBatch[] | bigint | undefined> {
  if (operation === 'count') {
    return countRows(input);
  }
  const batches: IcebergColumnBatch[] = [];
  let bytes = 0;
  let rows = 0;
  for await (const batch of input) {
    rows += batch.rowCount;
    if (rows > maxCollectedPartitionRows) {
      return;
    }
    const columns: Record<string, ArrayLike<unknown>> = {};
    Object.setPrototypeOf(columns, null);
    for (const [name, raw] of Object.entries(batch.columns)) {
      const vector = packed(raw);
      if (!vector) {
        return;
      }
      bytes += vector.bytes;
      if (bytes > maxCollectedPartitionBytes) {
        return;
      }
      columns[name] = vector.values;
    }
    batches.push({ rowCount: batch.rowCount, columns });
  }
  return batches;
}

export function transfer(
  batches?: readonly IcebergColumnBatch[] | bigint,
): ArrayBuffer[] {
  if (!batches || typeof batches === 'bigint') {
    return [];
  }
  const buffers = new Set<ArrayBuffer>();
  for (const batch of batches) {
    for (const values of Object.values(batch.columns)) {
      if (
        ArrayBuffer.isView(values) &&
        values.buffer instanceof ArrayBuffer
      ) {
        buffers.add(values.buffer);
      }
    }
  }
  return [...buffers];
}
