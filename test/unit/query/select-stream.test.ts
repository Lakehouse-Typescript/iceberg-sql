import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  ColumnBatch,
} from '../../../src/table-source/source.ts';
import type {
  ColumnCursor,
  Evaluate,
} from '../../../src/expression/expression.ts';
import type { Expr } from '../../../src/parser/ast.ts';
import type { SqlRow } from '../../../src/values/values.ts';
import { memorySource, SqlSession } from '../../../src/index.ts';
import {
  bindWhere,
  canonicalDistinctRow,
  distinctRows,
  filterColumnBatches,
} from '../../../src/query/select/select-stream.ts';

const batch = (values: readonly number[]): ColumnBatch => ({
  rowCount: values.length,
  vectors: [{ get: (index) => values[index] ?? null }],
});

async function* batches(
  ...input: readonly ColumnBatch[]
): AsyncGenerator<ColumnBatch, void, unknown> {
  yield* input;
}

test('binds multiple filters and preserves column batches when all rows match', async () => {
  const terms: Expr[] = [
    { type: 'boolean', value: true },
    { type: 'boolean', value: false },
  ];
  const predicate = bindWhere<SqlRow>(terms, (term) => {
    if (term.type !== 'boolean') {
      throw new Error('Expected a boolean term');
    }
    return () => term.value;
  });
  assert.equal(predicate?.([]), false);
  assert.equal(bindWhere([], () => () => true), undefined);

  const unchanged = batch([1, 2]);
  const allRows = await Array.fromAsync(filterColumnBatches(
    batches(unchanged),
    () => true,
  ));
  assert.equal(allRows[0], unchanged);
});

test('filters and remaps column batches, including empty selections', async () => {
  const predicate: Evaluate<ColumnCursor> = ({ vectors, index }) =>
    vectors[0]?.get(index) !== 2;
  const filtered = await Array.fromAsync(filterColumnBatches(
    batches(batch([1, 2, 3])), predicate,
  ));
  const vector = filtered[0]?.vectors[0];
  assert.equal(filtered[0]?.rowCount, 2);
  assert.deepEqual([vector?.get(0), vector?.get(1)], [1, 3]);

  const empty = await Array.fromAsync(filterColumnBatches(
    batches(batch([1, 2])), () => false,
  ));
  assert.deepEqual(empty, []);
});

test('yields during long column filters and distinct scans', async () => {
  const signal = new AbortController().signal;
  const input = batch(Array.from({ length: 1_024 }, (_, index) => index));
  const filtered = await Array.fromAsync(filterColumnBatches(
    batches(input), () => true, signal,
  ));
  assert.equal(filtered[0]?.rowCount, 1_024);

  const rows: SqlRow[] = Array.from(
    { length: 1_024 }, (_, index): SqlRow => [index],
  );
  async function* source(): AsyncGenerator<SqlRow, void, unknown> {
    yield* rows;
  }
  assert.equal(
    (await Array.fromAsync(distinctRows(source(), (row) => row, signal)))
      .length,
    1_024,
  );
});

test('normalizes signed zero in nested distinct values', async () => {
  const nested: SqlRow = [{
    kind: 'struct',
    fields: {
      zero: -0,
      list: { kind: 'list', elements: [-0] },
      map: { kind: 'map', entries: [[-0, -0]] },
    },
  }];
  const normalized = canonicalDistinctRow(nested);
  assert.deepEqual(normalized, [{
    kind: 'struct',
    fields: {
      zero: 0,
      list: { kind: 'list', elements: [0] },
      map: { kind: 'map', entries: [[0, 0]] },
    },
  }]);

  async function* source(): AsyncGenerator<SqlRow, void, unknown> {
    yield [-0];
    yield [0];
  }
  const distinct = await Array.fromAsync(distinctRows(
    source(), (row) => row, undefined, canonicalDistinctRow,
  ));
  assert.deepEqual(distinct, [[0]]);
});

test('SELECT DISTINCT returns canonical zero for signed-zero inputs', async () => {
  const sql = new SqlSession().register(
    'signed_zeros',
    memorySource([{ name: 'value', type: 'double' }], [[-0], [0]]),
  );
  const result = await sql.query('SELECT DISTINCT value FROM signed_zeros');
  assert.equal(result.rows.length, 1);
  assert.equal(Object.is(result.rows[0]?.[0], -0), false);
});
