import { SqlError, invalidArgument } from '../shared/errors.ts';
import type { SqlColumnBatch } from '../table-source/source.ts';
import type { SqlRow, SqlValue } from '../values/values.ts';

type Sequence<T> =
  | Iterable<T, unknown, unknown>
  | AsyncIterable<T, unknown, unknown>;

export type NamedRow = Readonly<Record<string, SqlValue>>;
export type NamedRowSource = {
  readonly columns: readonly { readonly name: string }[];
} & ({ readonly rows: Sequence<SqlRow> } | {
  readonly batches: Sequence<SqlColumnBatch>;
});

/** Read collected, streamed or columnar results one record at a time. */
export async function* namedRows(
  result: NamedRowSource,
  { signal }: { readonly signal?: AbortSignal | undefined } = {},
): AsyncGenerator<NamedRow, void, unknown> {
  signal?.throwIfAborted();
  const names = result.columns.map(column => column.name);
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) {
      throw new SqlError('AMBIGUOUS_COLUMN', `Use a unique alias for ${name}`);
    }
    seen.add(name);
  }

  // Give every label its own data property, including __proto__.
  const shape = Object.fromEntries(
    names.map((name): [string, null] => [name, null]),
  );
  function record<T>(
    input: T, get: (input: T, slot: number) => SqlValue | undefined,
  ): NamedRow {
    const row: Record<string, SqlValue> = { ...shape };
    let slot = 0;
    for (const name of names) {
      const value = get(input, slot++);
      if (value === undefined) {
        throw invalidArgument(`Missing SQL value for ${name}`);
      }
      row[name] = value;
    }
    return row;
  }

  if ('rows' in result) {
    const read = (row: SqlRow, slot: number) => row[slot];
    for await (const row of result.rows) {
      signal?.throwIfAborted();
      if (row.length !== names.length) {
        throw invalidArgument('Expected one SQL value per result column');
      }
      yield record(row, read);
      signal?.throwIfAborted();
    }
  } else {
    for await (const { rowCount, vectors } of result.batches) {
      signal?.throwIfAborted();
      if (!Number.isSafeInteger(rowCount) || rowCount < 0) {
        throw invalidArgument('Expected a nonnegative batch row count');
      }
      if (vectors.length !== names.length) {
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
