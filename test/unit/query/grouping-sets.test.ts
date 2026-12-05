import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memorySource, SqlSession } from '../../../src/index.ts';

test('GROUP BY resolves mixed-case source columns before SELECT aliases', async () => {
  const sql = new SqlSession().register(
    'items', memorySource([{ name: 'X', type: 'integer' }], [[1], [2]]),
  );
  assert.deepEqual(
    (await sql.query('SELECT 0 AS x, COUNT(*) FROM items GROUP BY x')).rows,
    [[0, 1n], [0, 1n]],
  );
  assert.deepEqual(
    (await sql.query('SELECT 0 AS y, COUNT(*) FROM items GROUP BY Y')).rows,
    [[0, 2n]],
  );
});

test('rollup distinguishes subtotal nulls from real nulls and keeps aggregate inputs intact', async () => {
  const sql = new SqlSession();
  const query =
    'SELECT a, b, GROUPING(a), GROUPING(b), GROUPING_ID(a,b) ' +
    'AS level,\n' +
    '      COUNT(*), COUNT(a), SUM(b)\n' +
    '    FROM (VALUES (1,1), (1,NULL), (NULL,1)) t(a,b)\n' +
    '    GROUP BY ROLLUP(t.a, b) ORDER BY level, a NULLS ' +
    'FIRST, b NULLS FIRST';
  const result = await sql.query(query);
  assert.deepEqual(
    result.columns.map(({ type }) => type),
    [
      'integer',
      'integer',
      'integer',
      'integer',
      'bigint',
      'bigint',
      'bigint',
      'bigint',
    ],
  );
  assert.deepEqual(result.rows, [
    [null, 1, 0, 0, 0n, 1n, 0n, 1n],
    [1, null, 0, 0, 0n, 1n, 1n, null],
    [1, 1, 0, 0, 0n, 1n, 1n, 1n],
    [null, null, 0, 1, 1n, 1n, 0n, 1n],
    [1, null, 0, 1, 1n, 2n, 2n, 1n],
    [null, null, 1, 1, 3n, 3n, 2n, 2n],
  ]);
  assert.match(JSON.stringify(await sql.explain(query)), /3 grouping sets/);
});

test('expands nested sets, tuple dimensions, adjacent levels, and legacy forms', async () => {
  const sql = new SqlSession();
  const source = 'FROM (VALUES (1,2,3)) t(a,b,c)';
  const cube = await sql.query(
    'SELECT a,b,c,GROUPING_ID(),count(*) ' +
      `${source}` +
      ' GROUP BY CUBE((a,b),c) ORDER BY GROUPING_ID()',
  );
  assert.deepEqual(cube.rows, [
    [1, 2, 3, 0n, 1n],
    [1, 2, null, 1n, 1n],
    [null, null, 3, 6n, 1n],
    [null, null, null, 7n, 1n],
  ]);
  const product =
    await sql.query(`SELECT a,c,b,GROUPING_ID(),count(*) ${source}
    GROUP BY a,GROUPING SETS(CUBE(c)),ROLLUP(b) ORDER BY GROUPING_ID()`);
  assert.deepEqual(product.rows, [
    [1, 3, 2, 0n, 1n],
    [1, 3, null, 1n, 1n],
    [1, null, 2, 2n, 1n],
    [1, null, null, 3n, 1n],
  ]);
  const legacy = await sql.query(`SELECT a,b,GROUPING_ID(),count(*) ${source}
    GROUP BY a,b GROUPING SETS((a),()) ORDER BY GROUPING_ID()`);
  assert.deepEqual(legacy.rows, [
    [1, null, 1n, 1n],
    [null, null, 3n, 1n],
  ]);
  assert.deepEqual(
    (
      await sql.query(
        'SELECT a,b,GROUPING_ID() ' +
          `${source}` +
          ' GROUP BY a,b WITH ROLLUP ORDER BY GROUPING_ID()',
      )
    ).rows,
    [
      [1, 2, 0n],
      [1, null, 1n],
      [null, null, 3n],
    ],
  );
  assert.deepEqual(
    (
      await sql.query(
        'SELECT a,b,GROUPING_ID() ' +
          `${source}` +
          ' GROUP BY a,b WITH CUBE ORDER BY GROUPING_ID()',
      )
    ).rows,
    [
      [1, 2, 0n],
      [1, null, 1n],
      [null, 2, 2n],
      [null, null, 3n],
    ],
  );
});

test('preserves repeated sets and follows Spark for an empty grouping analytics input', async () => {
  const sql = new SqlSession();
  const source = 'FROM (VALUES (1),(1),(2)) t(a)';
  const query =
    'SELECT a, count(*) ' +
    `${source}` +
    ' GROUP BY GROUPING SETS ((a),(a),(),()) ORDER BY a NULLS ' +
    'FIRST';
  assert.deepEqual((await sql.query(query)).rows, [
    [null, 3n],
    [null, 3n],
    [1, 2n],
    [1, 2n],
    [2, 1n],
    [2, 1n],
  ]);
  assert.deepEqual(
    (
      await sql.query(
        'SELECT a,count(*) ' +
          `${source}` +
          ' WHERE FALSE GROUP BY GROUPING SETS ((),(a))',
      )
    ).rows,
    [],
  );
  assert.deepEqual(
    (await sql.query(`SELECT count(*) ${source} WHERE FALSE GROUP BY ()`))
      .rows,
    [[0n]],
  );
});

test('yields while processing large grouping-set inputs', async () => {
  const input = Array.from({ length: 1_024 }, () => [1]);
  const sql = new SqlSession().register(
    'many_rows',
    memorySource([{ name: 'k', type: 'integer' }], input),
  );
  const result = await sql.query(
    'SELECT k, count(*) FROM many_rows ' +
      'GROUP BY ROLLUP(k) ORDER BY GROUPING(k)',
    { signal: new AbortController().signal },
  );

  assert.deepEqual(result.rows, [[1, 1_024n], [null, 1_024n]]);
});

test('uses grouped expressions for projection, HAVING, ordering and windows', async () => {
  const sql = new SqlSession();
  const result =
    await sql.query(`SELECT (a+b)+1 AS label, GROUPING((a+b)+1) AS subtotal,
      SUM(a) AS n, COUNT(*) OVER (PARTITION BY GROUPING_ID()) AS same_level
    FROM (VALUES (1,2),(2,1),(3,4)) t(a,b)
    GROUP BY ROLLUP((a+b)+1) HAVING SUM(a) >= 3
    ORDER BY GROUPING_ID(), label`);
  assert.deepEqual(result.rows, [
    [4, 0, 3n, 2n],
    [8, 0, 3n, 2n],
    [null, 1, 6n, 1n],
  ]);
  const mixed = await sql.query(
    'SELECT a,a+1, (a+1)*2, SUM(a) FROM (VALUES (1),(1),(2)) ' +
      't(a)\n' +
      '    GROUP BY GROUPING SETS ((a+1),(a)) ORDER BY ' +
      'GROUPING_ID(), COALESCE(a,a+1)',
  );
  assert.deepEqual(mixed.rows, [
    [null, 2, 4, 2n],
    [null, 3, 6, 2n],
    [1, null, null, 2n],
    [2, null, null, 2n],
  ]);
  const correlated =
    await sql.query(`WITH t(a) AS (VALUES (1),(2)), witness(a) AS (VALUES (1))
    SELECT t.a, EXISTS(SELECT 1 FROM witness w WHERE w.a = t.a), count(*)
    FROM t GROUP BY ROLLUP(t.a) ORDER BY GROUPING_ID(), t.a`);
  assert.deepEqual(correlated.rows, [
    [1, true, 1n],
    [2, false, 1n],
    [null, false, 2n],
  ]);
});

test('validates grouping indicator scope and argument order', async () => {
  const sql = new SqlSession();
  const source = 'FROM (VALUES (1,2,3)) t(a,b,c)';
  await assert.rejects(
    sql.query(`SELECT grouping(a) ${source} GROUP BY a`),
    /requires GROUPING SETS/,
  );
  await assert.rejects(
    sql.query(`SELECT grouping(a,b) ${source} GROUP BY CUBE(a,b)`),
    /Invalid arguments/,
  );
  await assert.rejects(
    sql.query(`SELECT grouping(c) ${source} GROUP BY ROLLUP(a,b)`),
    /must be a grouping expression/,
  );
  await assert.rejects(
    sql.query(`SELECT grouping_id(b,a) ${source} GROUP BY ROLLUP(a,b)`),
    /match the grouping expressions in order/,
  );
  await assert.rejects(
    sql.query(`SELECT c ${source} GROUP BY GROUPING SETS ((a),(b))`),
    /must appear in GROUP BY/,
  );
});

test('bounds grouping-set dimensions and generated set counts', async () => {
  const sql = new SqlSession();
  const queryForCube = (count: number) => {
    const names = Array.from({ length: count }, (_, index) => `c${index}`);
    const values = names.map(() => '1').join(', ');
    return `SELECT COUNT(*) FROM (VALUES (${values})) t(${names.join(', ')}) ` +
      `GROUP BY CUBE(${names.join(', ')})`;
  };

  await assert.rejects(sql.query(queryForCube(65)), {
    sqlCode: 'UNSUPPORTED_FEATURE',
    message: /Grouping sets support at most 64 grouping expressions/,
  });
  await assert.rejects(sql.query(queryForCube(13)), {
    sqlCode: 'UNSUPPORTED_FEATURE',
    message: /Grouping sets support at most 4096 generated sets/,
  });
});
