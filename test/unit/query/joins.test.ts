import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memorySource, SqlSession } from '../../../src/index.ts';
import type { TableProviderWithCapabilities } from '../../../src/index.ts';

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

  const lateralJoin = await sql.query(
    "SELECT u.value, b.marker " +
      "FROM UNNEST(SPLIT('x,y', ',')) AS u(value) " +
      "JOIN VALUES (10) AS b(marker) ON u.value = 'x'",
  );
  assert.deepEqual(lateralJoin.rows, [['x', 10]]);

  const sharedOrPredicate = await sql.query(`
    WITH a(id) AS (VALUES (1), (2)), b(id) AS (VALUES (1), (2))
    SELECT a.id FROM a CROSS JOIN b
    WHERE (a.id = 1 AND b.id = 1) OR (a.id = 1 AND b.id = 2)`);
  assert.deepEqual(sharedOrPredicate.rows, [[1], [1]]);

  const reorderedJoin = await sql.query(`
    WITH a(id) AS (VALUES (1), (2)), b(id) AS (VALUES (1), (2)),
      c(id) AS (VALUES (1), (2))
    SELECT a.id FROM a JOIN b ON a.id = b.id
      JOIN c ON b.id = c.id WHERE a.id > 0 ORDER BY a.id`);
  assert.deepEqual(reorderedJoin.rows, [[1], [2]]);

  const emptySource = memorySource([], [[]]);
  const emptySources = new SqlSession()
    .register('empty_left', emptySource)
    .register('empty_right', emptySource);
  assert.deepEqual(
    (await emptySources.query(
      'SELECT 1 FROM empty_left CROSS JOIN empty_right',
    )).rows,
    [[1]],
  );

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
  const left = memorySource([{ name: 'id', type: 'integer' }], [[1], [2]]);
  const right = memorySource(
    [
      { name: 'id', type: 'integer' },
      { name: 'flag', type: 'boolean' },
    ],
    [[1, false], [2, false]],
  );
  const pushed: unknown[] = [];
  const provider: TableProviderWithCapabilities = {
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

test('checks every USING key when some join columns have unknown types', async () => {
  const left = memorySource(
    [
      { name: 'x', type: 'integer' },
      { name: 'y', type: 'unknown' },
    ],
    [[1, 1], [1, 2]],
  );
  const right = memorySource(
    [
      { name: 'x', type: 'integer' },
      { name: 'y', type: 'unknown' },
    ],
    [[1, 2]],
  );
  const sql = new SqlSession().register('left_keys', left)
    .register('right_keys', right);

  assert.deepEqual(
    (await sql.query('SELECT * FROM left_keys JOIN right_keys USING (x, y)'))
      .rows,
    [[1, 2]],
  );
});

test('rejects map UNNEST when the source column has no map schema', async () => {
  const table = memorySource([{ name: 'payload', type: 'unknown' }], [[{
    kind: 'map', entries: [['key', 'value']],
  }]]);
  const sql = new SqlSession().register('unknown_maps', table);

  await assert.rejects(
    sql.query('SELECT * FROM unknown_maps m, UNNEST(m.payload) AS u'),
    {
      sqlCode: 'UNSUPPORTED_FEATURE',
      message: /UNNEST map type must be known while planning the query/,
    },
  );
});

test('ORDER BY resolves projected join keys before hidden input columns', async () => {
  const sql = new SqlSession();
  const from = ' FROM (VALUES (3, 10), (1, 12), (2, 11)) o(id, amount)' +
    " JOIN (VALUES (11, 'Blue'), (10, 'Red'), (12, 'Pink')) t(id, label)" +
    ' ON o.amount = t.id ';
  const run = async (select: string, order: string) =>
    (await sql.query('SELECT ' + select + from + order)).rows;

  assert.deepEqual(await run('o.id, t.label', 'ORDER BY id'), [
    [1, 'Pink'], [2, 'Blue'], [3, 'Red'],
  ]);
  assert.deepEqual(await run('o.id, t.label', 'ORDER BY abs(ID - 2), id'), [
    [2, 'Blue'], [1, 'Pink'], [3, 'Red'],
  ]);
  assert.deepEqual(await run('o.id, t.label', 'ORDER BY t.id LIMIT 1'), [
    [3, 'Red'],
  ]);
  assert.deepEqual(await run('o.*, t.label', 'ORDER BY -id LIMIT 1'), [
    [3, 10, 'Red'],
  ]);
  assert.deepEqual(await run('o.id, o.id', 'ORDER BY id LIMIT 1'), [[1, 1]]);
  assert.deepEqual(
    await run('o.id AS amount, o.amount', 'ORDER BY amount LIMIT 1'),
    [[3, 10]],
  );
  assert.deepEqual(await run('o.id, t.id', 'ORDER BY 2 LIMIT 1'), [[3, 10]]);
  assert.deepEqual(await run('o.id AS copy, t.id', 'ORDER BY id LIMIT 1'), [
    [3, 10],
  ]);
  assert.deepEqual(await run('DISTINCT o.id', 'ORDER BY id DESC'), [
    [3], [2], [1],
  ]);
  assert.deepEqual(
    await run('o.id, sum(t.id)', 'GROUP BY o.id ORDER BY id'),
    [[1, 12n], [2, 11n], [3, 10n]],
  );
  for (const projection of [
    'o.id, t.id', 'o.id AS id, t.id', 'o.id, t.id AS id',
    'o.id AS id, o.id AS id', 'o.id AS copy',
  ]) {
    await assert.rejects(run(projection, 'ORDER BY id'), {
      sqlCode: 'AMBIGUOUS_COLUMN',
    });
  }
  await assert.rejects(run('o.id, sum(t.id)', 'GROUP BY id ORDER BY id'), {
    sqlCode: 'AMBIGUOUS_COLUMN',
  });
});
