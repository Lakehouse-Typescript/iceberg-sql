import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memorySource, SqlSession } from '../../../src/index.ts';

const columns: Parameters<typeof memorySource>[0] = [
  { name: 'g', type: 'string' },
  { name: 'x', type: 'integer' },
];

function session(spill = false) {
  return new SqlSession({
    limits: spill ? { maxAggregateSpillBytes: 4 * 1024 * 1024 } : {},
  }).register(
    'items',
    memorySource(columns, [
      ['a', 4],
      ['a', 1],
      ['a', 3],
      ['a', 2],
      ['a', null],
      ['b', null],
    ]),
  );
}

test('computes ordered and direct percentiles with nulls and filters', async () => {
  const query =
    'SELECT g, median(x), percentile(x, 0.25), ' +
    'percentile_cont(0.25) WITHIN GROUP (ORDER BY x DESC), ' +
    'percentile_disc(0.5) WITHIN GROUP (ORDER BY x), ' +
    'percentile_approx(x, 0.5, 10000) FILTER (WHERE x > 1) ' +
    'FROM items GROUP BY g ORDER BY g';
  for (const spill of [false, true]) {
    assert.deepEqual((await session(spill).query(query)).rows, [
      ['a', 2.5, 1.75, 3.25, 2, 3],
      ['b', null, null, null, null, null],
    ]);
  }
  assert.deepEqual(
    (
      await session().query(
        'SELECT percentile_cont(NULL) WITHIN GROUP (ORDER BY x) ' +
          'FROM items WHERE false',
      )
    ).rows,
    [[null]],
  );
});

test('supports multiple fractions and validates percentile arguments', async () => {
  const sql = session();
  const result = await sql.query(
    'SELECT percentile_approx(x, ARRAY[0.0, 0.5, 1.0]) FROM items',
  );
  assert.deepEqual(result.rows, [[{ kind: 'list', elements: [1, 2, 4] }]]);
  for (const query of [
    'SELECT median(g) FROM items',
    'SELECT percentile(x, 1.1) FROM items',
    'SELECT percentile_approx(x, 0.5, 0) FROM items',
    'SELECT percentile_approx(x, x) FROM items',
    'SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY x, g) FROM items',
  ]) {
    await assert.rejects(sql.query(query), undefined, query);
  }
});

test('keeps approximate percentile ranks within the requested accuracy', async () => {
  const size = 50_000;
  const rows = Array.from({ length: size }, (_, index) => [
    'a',
    (index * 7919) % size,
  ]);
  const sql = new SqlSession({
    limits: { maxWorkingMemoryBytes: 2 * 1024 * 1024 },
  }).register('items', memorySource(columns, rows));
  const result = await sql.query(
    'SELECT percentile_approx(x, 0.9, 1000) FROM items',
  );
  const value = result.rows[0]?.[0];
  assert.equal(typeof value, 'number');
  assert.ok(Math.abs(Number(value) - 0.9 * size) <= size / 1000 + 1);
});
