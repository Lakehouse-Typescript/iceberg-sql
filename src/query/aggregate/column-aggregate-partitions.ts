import { SqlError } from '../../shared/errors.ts';
import { signed64Bits } from '../../values/constants.ts';
import type { ScopeColumn, Evaluate } from '../../expression/expression.ts';
import { columnVector } from '../../table-source/source.ts';
import type {
  ColumnVector, SqlColumnBatch,
} from '../../table-source/source.ts';
import { truth } from '../../values/values.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';
import { groupColumnBatches } from './column-groups.ts';
import type { ColumnGroup } from './column-groups.ts';
import { compact, exactArithmetic } from './column-aggregate-coefficient.ts';
import type { ExactCoefficient } from './column-aggregate-coefficient.ts';
import { requireValue } from '../../shared/require-value.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';
import {
  maxGroupedCountPartitionGroups,
  maxOrderedGroupsForPartitionResult,
} from './aggregate-policy.ts';

export interface GroupedRowCounts {
  readonly columns: readonly CountGroupColumn[];
  readonly rowCounts: Float64Array<ArrayBuffer>;
}

interface CountGroupColumn {
  readonly values: ArrayLike<SqlValue>;
  readonly indices?: Uint32Array<ArrayBuffer>;
}

function packCountColumn(
  values: SqlValue[],
  type: ScopeColumn['type'],
): CountGroupColumn {
  if (
    type === 'bigint' &&
    values.every(
      (value): value is bigint =>
        typeof value === 'bigint' &&
        BigInt.asIntN(signed64Bits, value) === value,
    )
  ) {
    return { values: BigInt64Array.from(values) };
  }
  if (
    type === 'integer' &&
    values.every((value): value is number => typeof value === 'number')
  ) {
    return { values: Float64Array.from(values) };
  }
  if (type !== 'string') {
    return { values };
  }
  const dictionary = new Map<SqlValue, number>();
  const unique: SqlValue[] = [];
  const indices = new Uint32Array(values.length);
  for (const [index, value] of values.entries()) {
    let code = dictionary.get(value);
    if (code === undefined) {
      dictionary.set(value, (code = unique.length));
      unique.push(value);
      if (unique.length > values.length / 2) {
        return { values };
      }
    }
    indices[index] = code;
  }
  return { values: unique, indices };
}

export interface OrderedColumnGroups {
  readonly first?: ColumnGroup | undefined;
  readonly last?: ColumnGroup | undefined;
  readonly passed: readonly SqlRow[];
}

const addExact = exactArithmetic('+');

export function prepareGroupedCounts(
  indices: readonly number[],
  columns: readonly ScopeColumn[],
  accumulate: ReturnType<typeof groupColumnBatches<ColumnGroup>>,
  create: (example: SqlRow) => ColumnGroup,
  finish: (
    groups: readonly ColumnGroup[],
  ) => Generator<SqlRow, void, unknown>,
) {
  return {
    async partial(
      input: AsyncIterable<SqlColumnBatch, unknown, unknown>,
    ): Promise<GroupedRowCounts | undefined> {
      const groups = await accumulate(
        input,
        undefined,
        maxGroupedCountPartitionGroups,
      );
      if (!groups) {
        return;
      }
      const rowCounts = new Float64Array(groups.length);
      for (const [index, group] of groups.entries()) {
        if (typeof group.rows === 'bigint') {
          return;
        }
        rowCounts[index] = group.rows;
      }
      const packed = columns.map(({ type }, index) =>
        packCountColumn(
          groups.map(({ example }) =>
            requireValue(example[index], 'Missing grouped count value'),
          ),
          type,
        ),
      );
      return { columns: packed, rowCounts };
    },
    async *merge(
      parts: readonly GroupedRowCounts[],
      signal?: AbortSignal,
      memory?: MemoryReservation,
    ): AsyncGenerator<SqlRow, void, unknown> {
      const width = columns.length;
      const collect = groupColumnBatches(
        indices,
        columns,
        (example) => create(example.slice(0, width)),
        (group, vectors, row) => {
          const count = requireValue(vectors[width], 'Missing count vector');
          const value = count.get(row);
          if (typeof value !== 'number') {
            throw new SqlError(
              'INTERNAL_ERROR',
              'Expected a numeric grouped row count',
            );
          }
          group.rows = addExact(group.rows, value);
        },
      );
      const batches = (async function* () {
        for (const { columns: packed, rowCounts } of parts) {
          const vectors = packed.map(unpackCountColumn);
          vectors.push(columnVector(rowCounts));
          yield { rowCount: rowCounts.length, vectors };
        }
      })();
      yield* finish(
        requireValue(
          await collect(batches, signal, Infinity, memory),
          'Missing merged count groups',
        ),
      );
    },
  };
}

function unpackCountColumn({
  values,
  indices,
}: CountGroupColumn): ColumnVector {
  if (!indices) {
    return columnVector(values);
  }
  return {
    get(row) {
      const index = requireValue(indices[row], 'Missing group index');
      return requireValue(values[index], 'Missing dictionary value');
    },
  };
}

function orderedKey(
  value: SqlValue | undefined,
): ExactCoefficient | undefined {
  if (typeof value === 'bigint') {
    return compact(value);
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return value;
  }
}

export function prepareOrderedGroups(
  slot: number,
  create: (example: SqlRow) => ColumnGroup,
  finish: (group: ColumnGroup) => SqlRow,
  add: (
    group: ColumnGroup,
    vectors: readonly ColumnVector[],
    row: number,
  ) => void,
  mergeGroup: (target: ColumnGroup, group: ColumnGroup) => void,
) {
  return {
    async reduce(
      input: AsyncIterable<SqlColumnBatch, unknown, unknown>,
      having: Evaluate,
    ): Promise<OrderedColumnGroups | undefined> {
      let first: ColumnGroup | undefined;
      let active: ColumnGroup | undefined;
      let previous: ExactCoefficient | undefined;
      const passed: SqlRow[] = [];
      function advance(example: SqlRow) {
        if (!active) {
          active = create(example);
          return;
        }
        if (!first) {
          first = active;
          active = create(example);
          return;
        }
        const result = finish(active);
        if (truth(having(result)) === true) {
          passed.push(result);
        }
        active.example = example;
        active.rows = 0;
        active.totals.fill(null);
        active.small.fill(0);
        active.counts.fill(0n);
      }
      for await (const { rowCount, vectors } of input) {
        const key = requireValue(vectors[slot], 'Missing ordered group key');
        for (let row = 0; row < rowCount; row++) {
          const next = orderedKey(key.get(row));
          if (next === undefined) {
            return;
          }
          if (previous !== next) {
            if (previous !== undefined && previous > next) {
              return;
            }
            previous = next;
            const example = vectors.map((vector) => vector.get(row));
            advance(example);
            if (passed.length > maxOrderedGroupsForPartitionResult) {
              return;
            }
          }
          add(requireValue(active, 'Missing active group'), vectors, row);
        }
      }
      return first
        ? { first, last: active, passed }
        : { first: active, passed };
    },
    merge(
      parts: readonly OrderedColumnGroups[],
      signal?: AbortSignal,
    ): Iterable<SqlRow, unknown, unknown> | undefined {
      const key = (group: ColumnGroup) =>
        requireValue(orderedKey(group.example[slot]), 'Missing group key');
      let previous: ColumnGroup | undefined;
      for (const { first, last } of parts) {
        if (!first) {
          continue;
        }
        if (previous && key(previous) > key(first)) {
          return;
        }
        previous = last ?? first;
      }
      return (function* () {
        let pending: ColumnGroup | undefined;
        for (const { first, last, passed } of parts) {
          signal?.throwIfAborted();
          if (!first) {
            continue;
          }
          if (pending && key(pending) === key(first)) {
            mergeGroup(pending, first);
          } else {
            if (pending) {
              yield finish(pending);
            }
            pending = first;
          }
          if (last) {
            yield finish(pending);
            yield* passed;
            pending = last;
          }
        }
        if (pending) {
          yield finish(pending);
        }
      })();
    },
  };
}
