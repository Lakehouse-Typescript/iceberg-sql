import type { ColumnarBatch } from 'spark-typescript/columnar';
import { SqlError, invalidArgument } from '../shared/errors.ts';
import type { SqlValue } from '../values/values.ts';

type Sequence<T> =
  | Iterable<T, unknown, unknown>
  | AsyncIterable<T, unknown, unknown>;

function isCollected<T>(rows: Sequence<T>): rows is readonly T[] {
  return Array.isArray(rows) && !(Symbol.asyncIterator in rows);
}

/** Dynamic labels include `undefined` until their presence is checked. */
export type NamedRow<Value = SqlValue, Name extends string = string> =
  Record<never, never> extends Record<Name, unknown>
    ? Readonly<Partial<Record<Name, Value>>>
    : Readonly<Record<Name, Value>>;
type Labels = readonly { readonly name: string }[];
export type NamedRowSource<Value = SqlValue> = {
  readonly columns: Labels;
} & ({ readonly rows: Sequence<readonly Value[]> } | {
  readonly batches: Sequence<ColumnarBatch<Value>>;
});

export interface NamedRowOptions {
  readonly signal?: AbortSignal | undefined;
  /** Output labels in order. An empty list emits one empty record per row. */
  readonly columns?: readonly string[] | undefined;
}

// A union in one slot contributes a single label at runtime.
type FixedName<Name extends string, All = Name> =
  Name extends unknown
    ? [All] extends [Name]
      ? Record<never, never> extends Record<Name, unknown> ? never : Name
      : never
    : never;
type Slots<T> = keyof T & `${number}`;
// A variadic tuple exposes indexed keys for its prefix only.
type FixedSuffix<C extends readonly string[], Found extends string = never> =
  C extends readonly [...infer Rest extends string[], infer Last extends string]
    ? FixedSuffix<Rest, Found | FixedName<Last>> : Found;
type FixedNames<C extends readonly string[]> = {
  [I in Slots<C>]: FixedName<C[I]>;
}[Slots<C>] | (number extends C['length'] ? FixedSuffix<C> : never);

// Prefer the async iterator when a source supplies both protocols.
type Item<S> = S extends AsyncIterable<infer T, unknown, unknown> ? T
  : S extends Iterable<infer T, unknown, unknown> ? T : never;
type Cells<Vectors extends readonly unknown[]> = {
  [I in keyof Vectors]: Vectors[I] extends { get(index: number): infer V }
    ? V : never;
};
type Values<S> = S extends { readonly rows: infer R } ? Item<R>
  : S extends { readonly batches: infer B }
    ? Item<B> extends ColumnarBatch<unknown> ? Cells<Item<B>['vectors']> : never
    : never;

type ValueAt<R extends readonly unknown[], I> =
  [R] extends [never] ? unknown : I extends keyof R ? R[I] : R[number];
type RowShape<C extends Labels, R extends readonly unknown[]> =
  C extends Labels ? {
    readonly [I in Slots<C> as FixedName<C[I]['name']>]: ValueAt<R, I>;
  } & (number extends C['length']
    ? Readonly<Partial<Record<C[number]['name'], ValueAt<R, number>>>>
    : string extends C[number]['name']
      ? Readonly<Partial<Record<string, ValueAt<R, number>>>>
      : { readonly [I in Slots<C> as C[I]['name']]?: ValueAt<R, I> })
  : never;

type Project<Row, Names> = Names extends readonly string[]
  ? Row extends unknown
    ? FixedNames<Names> extends keyof Row ? {
      readonly [K in FixedNames<Names>]: Exclude<Row[K], undefined>;
    } & {
      readonly [K in Names[number] & keyof Row]?: Exclude<Row[K], undefined>;
    } : never
    : never
  : Row;
type Chosen<O> = O extends NamedRowOptions
  ? 'columns' extends keyof O ? O['columns'] : undefined
  : undefined;

/** Infer the named view of a positional query result or batch stream. */
export type NamedRowOf<
  Source extends NamedRowSource<unknown>,
  Columns extends readonly string[] | undefined = undefined,
> = Source extends NamedRowSource<unknown>
  ? Project<RowShape<Source['columns'], Values<Source>>, Columns>
  : never;

/** Keep each literal output label paired with its own cell type. */
export function namedRows<
  const Source extends NamedRowSource<unknown>,
  const Options extends NamedRowOptions | undefined = undefined,
>(
  result: Source,
  options?: Options,
): AsyncGenerator<NamedRowOf<Source, Chosen<Options>>, void, unknown>;
/** Explicit value types also support homogeneous result sources. */
export function namedRows<Value, const Columns extends readonly string[]>(
  result: NamedRowSource<Value>,
  options: NamedRowOptions & { readonly columns: Columns },
): AsyncGenerator<Project<NamedRow<Value>, Columns>, void, unknown>;
export function namedRows<Value = SqlValue>(
  result: NamedRowSource<Value>,
  options?: NamedRowOptions,
): AsyncGenerator<NamedRow<Value>, void, unknown>;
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
