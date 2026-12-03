import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import type { ColumnBatch } from '../../../src/table-source/source.ts';
import type { SqlRow, SqlValue } from '../../../src/values/values.ts';
import {
  groupColumnBatches,
} from '../../../src/query/aggregate/column-groups.ts';
import type {
  ColumnGroup,
} from '../../../src/query/aggregate/column-groups.ts';
import {
  prepareGroupedCounts,
  prepareOrderedGroups,
} from '../../../src/query/aggregate/column-aggregate-partitions.ts';
import type {
  GroupedRowCounts,
} from '../../../src/query/aggregate/column-aggregate-partitions.ts';
import {
  maxOrderedGroupsForPartitionResult,
} from '../../../src/query/aggregate/aggregate-policy.ts';

function group(example: SqlRow): ColumnGroup {
  return {
    example,
    totals: [null],
    small: new Float64Array(1),
    counts: [0n],
    rows: 0,
  };
}

async function* batch(
  columns: readonly (readonly SqlValue[])[],
): AsyncGenerator<ColumnBatch, void, unknown> {
  const rowCount = columns[0]?.length ?? 0;
  yield {
    rowCount,
    vectors: columns.map((values) => ({
      get: (index) => values[index] ?? null,
    })),
  };
}

const countColumns: readonly ScopeColumn[] = [
  { name: 'id', type: 'integer' },
  { name: 'tag', type: 'string' },
];

test('packs grouped count partials and merges duplicate groups', async () => {
  const accumulate = groupColumnBatches<ColumnGroup>(
    [0],
    countColumns,
    group,
    (current) => {
      current.rows = Number(current.rows) + 1;
    },
  );
  const counts = prepareGroupedCounts(
    [0],
    countColumns,
    accumulate,
    group,
    function* (groups) {
      for (const current of groups) {
        yield [current.example[0] ?? null, Number(current.rows)];
      }
    },
  );
  const first = await counts.partial(batch([
    [1, 1, 2, 2],
    ['shared', 'shared', 'shared', 'shared'],
  ]));
  const second = await counts.partial(batch([
    [2, 3],
    ['shared', 'other'],
  ]));
  assert(first && second);
  assert(first.columns[0]?.values instanceof Float64Array);
  assert.deepEqual(first.columns[1]?.values, ['shared']);
  assert(first.columns[1]?.indices instanceof Uint32Array);
  assert.deepEqual(
    await Array.fromAsync(counts.merge([first, second])),
    [[1, 2], [2, 3], [3, 1]],
  );

  const noGroups = await counts.partial(batch([[], []]));
  assert.deepEqual(noGroups?.rowCounts, new Float64Array());
});

test('reduces ordered groups, merges partition boundaries, and rejects bad order', async () => {
  const finish = (current: ColumnGroup): SqlRow => [
    current.example[0] ?? null,
    Number(current.rows),
  ];
  const ordered = prepareOrderedGroups(
    0,
    group,
    finish,
    (current, _vectors, _row) => {
      current.rows = Number(current.rows) + 1;
    },
    (target, other) => {
      target.rows = Number(target.rows) + Number(other.rows);
    },
  );
  const first = await ordered.reduce(
    batch([[1, 2, 4]]),
    () => true,
  );
  const second = await ordered.reduce(
    batch([[4, 5]]),
    () => true,
  );
  assert(first && second);
  assert.deepEqual(first.passed, [[2, 1]]);
  assert.deepEqual(
    Array.from(ordered.merge([first, second]) ?? []),
    [[1, 1], [2, 1], [4, 2], [5, 1]],
  );
  assert.equal(ordered.merge([second, first]), undefined);
  assert.equal(
    await ordered.reduce(batch([['a', 'b']]), () => true), undefined,
  );

  const controller = new AbortController();
  controller.abort(new Error('stop ordered merge'));
  const merged = ordered.merge([first, second], controller.signal);
  assert(merged);
  assert.throws(() => Array.from(merged), /stop ordered merge/);
});

test('packs grouped count values according to their SQL types', async () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'id', type: 'bigint' },
    { name: 'amount', type: 'integer' },
    { name: 'tag', type: 'string' },
  ];
  const accumulate = groupColumnBatches<ColumnGroup>(
    [0],
    columns,
    group,
    (current) => {
      current.rows = Number(current.rows) + 1;
    },
  );
  const grouped = prepareGroupedCounts(
    [0], columns, accumulate, group,
    function* (): Generator<SqlRow, void, unknown> {},
  );
  const smallValues = await grouped.partial(batch([
    [1n, 2n],
    [10, 20],
    ['shared', 'shared'],
  ]));
  assert(smallValues);
  assert(smallValues.columns[0]?.values instanceof BigInt64Array);
  assert(smallValues.columns[1]?.values instanceof Float64Array);
  assert(smallValues.columns[2]?.indices instanceof Uint32Array);

  const wideValues = await grouped.partial(batch([
    [1n, 1n << 63n],
    [10, null],
    ['first', 'second'],
  ]));
  assert(wideValues);
  assert.deepEqual(wideValues.columns[0]?.values, [1n, 1n << 63n]);
  assert.deepEqual(wideValues.columns[1]?.values, [10, null]);
  assert.deepEqual(wideValues.columns[2]?.values, ['first', 'second']);
  assert.equal(wideValues.columns[2]?.indices, undefined);
});

test('declines incomplete grouped count partitions and validates merged counts', async () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer' },
  ];
  const noGroups = async (): Promise<ColumnGroup[] | undefined> => undefined;
  const declined = prepareGroupedCounts(
    [0], columns, noGroups, group,
    function* (): Generator<SqlRow, void, unknown> {},
  );
  assert.equal(await declined.partial(batch([[1]])), undefined);

  const exactCounts = prepareGroupedCounts(
    [0],
    columns,
    groupColumnBatches<ColumnGroup>(
      [0], columns, group, (current) => { current.rows = 1n; },
    ),
    group,
    function* (): Generator<SqlRow, void, unknown> {},
  );
  assert.equal(await exactCounts.partial(batch([[1]])), undefined);

  const malformed: GroupedRowCounts = {
    columns: [{ values: [1] }],
    rowCounts: Float64Array.of(1),
  };
  Reflect.set(malformed, 'rowCounts', ['not a count']);
  await assert.rejects(
    Array.fromAsync(exactCounts.merge([malformed])),
    { sqlCode: 'INTERNAL_ERROR' },
  );
});

test('returns no ordered partition for empty or descending keys', async () => {
  const ordered = prepareOrderedGroups(
    0,
    group,
    (current) => [current.example[0] ?? null],
    (current) => {
      current.rows = Number(current.rows) + 1;
    },
    () => {},
  );
  const empty = await ordered.reduce(batch([[]]), () => true);
  assert(empty);
  assert.deepEqual(empty, { first: undefined, passed: [] });
  assert.deepEqual(Array.from(ordered.merge([empty]) ?? []), []);
  assert.equal(
    await ordered.reduce(batch([[2, 1]]), () => true),
    undefined,
  );

  const repeated = await ordered.reduce(batch([[1, 1, 2, 2]]), () => false);
  assert(repeated);
  assert.equal(repeated.first?.rows, 2);
  assert.equal(repeated.last?.rows, 2);
  assert.deepEqual(repeated.passed, []);

  const bigint = await ordered.reduce(batch([[1n, 1n, 2n]]), () => true);
  assert(bigint);

  const first = await ordered.reduce(batch([[1]]), () => true);
  const second = await ordered.reduce(batch([[2]]), () => true);
  assert(first && second);
  assert.deepEqual(
    Array.from(ordered.merge([first, second]) ?? []),
    [[1], [2]],
  );

  const tooMany = Array.from(
    { length: maxOrderedGroupsForPartitionResult + 3 },
    (_value, index) => index,
  );
  assert.equal(await ordered.reduce(batch([tooMany]), () => true), undefined);
});
