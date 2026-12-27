import type { ColumnarBatch } from 'spark-typescript/columnar';
import { SqlError, invalidArgument } from '../shared/errors.ts';
import type { SqlValue } from '../values/values.ts';

type Sequence<T> =
  | Iterable<T, unknown, unknown>
  | AsyncIterable<T, unknown, unknown>;

function isCollected<T>(rows: Sequence<T>): rows is readonly T[] {
  return Array.isArray(rows) && !(Symbol.asyncIterator in rows);
}

export type NamedRow<Value = SqlValue> = Readonly<Record<string, Value>>;
export type NamedRowSource<Value = SqlValue> = {
  readonly columns: readonly { readonly name: string }[];
} & ({ readonly rows: Sequence<readonly Value[]> } | {
  readonly batches: Sequence<ColumnarBatch<Value>>;
});

export interface NamedRowOptions {
  readonly signal?: AbortSignal | undefined;
  /** Output labels in order. An empty list emits one empty record per row. */
  readonly columns?: readonly string[] | undefined;
}

/** Read collected, streamed or columnar results one record at a time. */
export async function* namedRows<Value = SqlValue>(
  result: NamedRowSource<Value>,
  { signal, columns }: NamedRowOptions = {},
): AsyncGenerator<NamedRow<Value>, void, unknown> {
  signal?.throwIfAborted();
  const width = result.columns.length;
  const positions = new Map<string, number>();
  for (const [slot, { name }] of result.columns.entries()) {
    if (positions.has(name)) {
      throw new SqlError('AMBIGUOUS_COLUMN', `Use a unique alias for ${name}`);
    }
    positions.set(name, slot);
  }
  const names = columns ? [...columns] : [...positions.keys()];
  if (columns && new Set(names).size !== names.length) {
    throw new SqlError('AMBIGUOUS_COLUMN', 'Select each column once');
  }
  const slots = columns && names.map(name => {
    const slot = positions.get(name);
    if (slot === undefined) {
      throw new SqlError('COLUMN_NOT_FOUND', `Unknown result column ${name}`);
    }
    return slot;
  });

  // Give every label its own data property, including __proto__.
  const shape: object = Object.fromEntries(
    names.map((name): [string, null] => [name, null]),
  );
  function record<T>(
    input: T, get: (input: T, slot: number) => Value | undefined,
  ): NamedRow<Value> {
    const row: Record<string, Value> = { ...shape };
    let index = 0;
    for (const name of names) {
      const value = get(input, slots?.[index] ?? index);
      index++;
      if (value === undefined) {
        throw invalidArgument(`Missing SQL value for ${name}`);
      }
      row[name] = value;
    }
    signal?.throwIfAborted();
    return row;
  }

  if ('rows' in result) {
    const { rows } = result;
    const read = (row: readonly Value[], slot: number) => row[slot];
    const fromRow = (row: readonly Value[]) => {
      if (row.length !== width) {
        throw invalidArgument('Expected one SQL value per result column');
      }
      return record(row, read);
    };
    // Collected results already hold each row, so only the yield needs a wait.
    if (isCollected(rows)) {
      for (const row of rows) {
        yield fromRow(row);
        signal?.throwIfAborted();
      }
    } else {
      for await (const row of rows) {
        signal?.throwIfAborted();
        yield fromRow(row);
        signal?.throwIfAborted();
      }
    }
  } else {
    for await (const { rowCount, vectors } of result.batches) {
      signal?.throwIfAborted();
      if (!Number.isSafeInteger(rowCount) || rowCount < 0) {
        throw invalidArgument('Expected a nonnegative batch row count');
      }
      if (vectors.length !== width) {
        throw invalidArgument('Expected one vector per result column');
      }
      const read = (index: number, slot: number) => vectors[slot]?.get(index);
      for (let index = 0; index < rowCount; index++) {
        yield record(index, read);
        signal?.throwIfAborted();
      }
    }
  }
  signal?.throwIfAborted();
}
