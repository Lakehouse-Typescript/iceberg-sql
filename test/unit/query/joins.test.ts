import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryTable, SqlSession } from '../../../src/index.ts';
import type { TableProvider } from '../../../src/index.ts';

test('SEMI and ANTI joins to UNNEST return each matching left row once', async () => {
  const sql = new SqlSession();
  const semi = await sql.query(
    "SELECT * FROM VALUES (1), (2), (3) AS a(id) " +
      "LEFT SEMI JOIN UNNEST(SPLIT('1,1,2', ',')) AS u(value) " +
      'ON CAST(a.id AS STRING) = u.value ORDER BY id',
  );
  assert.deepEqual(semi.columns.map(({ name }) => name), ['id']);
  assert.deepEqual(semi.rows, [[1], [2]]);

  const anti = await sql.query(
    "SELECT * FROM VALUES (1), (2), (3) AS a(id) " +
      "LEFT ANTI JOIN UNNEST(SPLIT('2,2', ',')) AS u(value) " +
      'ON CAST(a.id AS STRING) = u.value ORDER BY id',
  );
  assert.deepEqual(anti.columns.map(({ name }) => name), ['id']);
  assert.deepEqual(anti.rows, [[1], [3]]);
});

test('moves subquery predicates out of inner joins and rejects outer joins', async () => {
  const sql = new SqlSession();
  const deferred = await sql.query(`
    WITH a(k) AS (VALUES (1), (2)), b(k) AS (VALUES (1), (2)),
      c(k) AS (VALUES (2))
    SELECT a.k FROM a JOIN b ON a.k = b.k AND EXISTS (
      SELECT 1 FROM c WHERE c.k = a.k
    ) WHERE a.k > 0 ORDER BY a.k`);
  assert.deepEqual(deferred.rows, [[2]]);

  const deferredOnly = await sql.query(`
    WITH a(k) AS (VALUES (1), (2)), b(k) AS (VALUES (1), (2)),
      c(k) AS (VALUES (1))
    SELECT a.k FROM a JOIN b ON a.k = b.k
      JOIN c ON EXISTS (SELECT 1)
    ORDER BY a.k`);
  assert.deepEqual(deferredOnly.rows, [[1], [2]]);

  const lateralComma = await sql.query(
    "SELECT a.id, u.value, b.marker " +
      "FROM VALUES (1), (2) AS a(id), " +
      "UNNEST(SPLIT('x,y', ',')) AS u(value), " +
      'VALUES (10) AS b(marker) ORDER BY a.id, u.value',
  );
  assert.deepEqual(lateralComma.rows, [
    [1, 'x', 10], [1, 'y', 10], [2, 'x', 10], [2, 'y', 10],
  ]);

  await assert.rejects(sql.query(`
    WITH a(k) AS (VALUES (1)), b(k) AS (VALUES (1)), c(k) AS (VALUES (1))
    SELECT a.k FROM a LEFT JOIN b ON a.k = b.k AND EXISTS (
      SELECT 1 FROM c WHERE c.k = a.k
    )`), {
    sqlCode: 'UNSUPPORTED_FEATURE',
    message: /Subqueries in JOIN predicates are not supported/,
  });
});

test('SEMI and ANTI WHERE clauses cannot read the hidden right side', async () => {
  const left = memoryTable([{ name: 'id', type: 'integer' }], [[1], [2]]);
  const right = memoryTable(
    [
      { name: 'id', type: 'integer' },
      { name: 'flag', type: 'boolean' },
    ],
    [[1, false], [2, false]],
  );
  const pushed: unknown[] = [];
  const provider: TableProvider = {
    ...right,
    supportsPredicatePushdown: true,
    exactColumnPredicates: true,
    scan(request) {
      pushed.push(request.where);
      return right.scan(request);
    },
  };
  const sql = new SqlSession().register('left_table', left)
    .register('right_table', provider);

  for (const type of ['SEMI', 'ANTI']) {
    await assert.rejects(
      sql.query(
        `SELECT l.id FROM left_table l LEFT ${type} JOIN right_table r ` +
          'ON l.id = r.id WHERE r.flag = FALSE',
      ),
      { sqlCode: 'COLUMN_NOT_FOUND', message: /r\.flag/ },
    );
  }
  assert.deepEqual(pushed, []);
});
