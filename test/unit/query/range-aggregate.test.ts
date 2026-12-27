import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqlSession } from '../../../src/index.ts';

test('range aggregates preserve empty results, filters and prefix overflow', async () => {
  const session = new SqlSession();
  const query = async (sql: string) => (await session.query(sql)).rows;
  assert.deepEqual(
    await query('SELECT count(*), sum(id), avg(id) FROM range(5, -6, -2)'),
    [[6n, 0n, 0]]);
  assert.deepEqual(
    await query('SELECT count(*), sum(id), avg(id) FROM range(0)'),
    [[0n, null, null]]);
  assert.deepEqual(
    await query('SELECT count(*), sum(id) FROM range(5) WHERE id > 2'),
    [[2n, 7n]]);
  assert.deepEqual(
    await query(
      'SELECT id % 3 AS k, count(*), sum(id) FROM range(10) ' +
      'WHERE id % 2 = 0 GROUP BY id % 3 ORDER BY k',
    ),
    [[0n, 2n, 6n], [1n, 1n, 4n], [2n, 2n, 10n]],
  );
  assert.deepEqual(
    await query(
      'SELECT id % 3 AS k, count(*) FROM range(10) ' +
      'WHERE null GROUP BY id % 3',
    ),
    [],
  );
  await assert.rejects(
    query(
      'SELECT sum(id) FROM range(-7000000000000000000, ' +
      '7000000000000000001, 3500000000000000000)',
    ),
    { sqlCode: 'NUMERIC_OUT_OF_RANGE' },
  );
});
