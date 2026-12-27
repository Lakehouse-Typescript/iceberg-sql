import { SqlError, invalidArgument } from '../shared/errors.ts';
import type { SqlRow, SqlValue } from '../values/values.ts';

/** Read query or stream results by name, keeping exact SQL values. */
export async function* namedRows(result: {
  readonly columns: readonly { readonly name: string }[];
  readonly rows: Iterable<SqlRow> | AsyncIterable<SqlRow>;
}): AsyncGenerator<Readonly<Record<string, SqlValue>>, void, unknown> {
  const names = result.columns.map(column => column.name);
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) {
      throw new SqlError('AMBIGUOUS_COLUMN', `Use a unique alias for ${name}`);
    }
    seen.add(name);
  }
  // Give every label its own data property, including __proto__.
  const shape = Object.fromEntries(names.map(name => [name, null] as const));
  for await (const row of result.rows) {
    if (row.length !== names.length) {
      throw invalidArgument('Expected one SQL value per result column');
    }
    const record: Record<string, SqlValue> = { ...shape };
    for (let index = 0; index < names.length; index++) {
      const name = names[index]!;
      const value = row[index];
      if (value === undefined) {
        throw invalidArgument(`Missing SQL value for ${name}`);
      }
      record[name] = value;
    }
    yield record;
  }
}
