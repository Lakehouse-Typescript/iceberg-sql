import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decimal,
  formatTimestamp,
  memoryTable,
  SqlSession,
  timestamp,
} from '../../../src/index.ts';

test('requires ordering for ranking windows and accepts aggregate filters', async () => {
  const sql = new SqlSession();
  for (const call of ['ROW_NUMBER()', 'RANK()', 'CUME_DIST()', 'NTILE(2)']) {
    await assert.rejects(
      sql.query(`SELECT ${call} OVER () FROM VALUES (1) AS t(x)`),
      /requires window ORDER BY/,
    );
  }
  const result = await sql.query(
    'SELECT COUNT(*) FILTER (WHERE x = 1) OVER () ' +
      'FROM VALUES (1), (2) AS t(x)',
  );
  assert.deepEqual(result.rows, [[1n], [1n]]);
});

test('first_value respects its ordered prefix frame with filters and nulls', async () => {
  const sql = new SqlSession();
  const result = await sql.query(
    'SELECT id, first_value(v) IGNORE NULLS OVER (ORDER BY id), ' +
      'first_value(v) FILTER (WHERE id >= 3) OVER (ORDER BY id) ' +
      'FROM (VALUES (1, NULL), (2, NULL), (3, 7), (4, 9)) t(id, v) ' +
      'ORDER BY id',
  );
  assert.deepEqual(result.rows, [
    [1, null, null],
    [2, null, null],
    [3, 7, 7],
    [4, 7, 7],
  ]);
});

test('compares RANGE and ROWS frames across descending peers and NULLs', async () => {
  const db = new SqlSession().register(
    'scores',
    memoryTable(
      [
        { name: 'id', type: 'integer' },
        { name: 'score', type: 'integer' },
      ],
      [
        [1, 1],
        [2, 2],
        [3, 4],
        [4, 4],
        [5, 5],
        [6, null],
      ],
    ),
  );
  const result = await db.query(
    'SELECT id, DENSE_RANK() OVER (ORDER BY score DESC NULLS LAST) AS rank,\n' +
      '    SUM(score) OVER (ORDER BY score DESC NULLS LAST RANGE BETWEEN ' +
      '1 PRECEDING AND ' +
      'CURRENT ROW) AS by_value,\n' +
      '    COUNT(*) OVER (ORDER BY score DESC NULLS LAST ROWS BETWEEN ' +
      '1 FOLLOWING AND 2 ' +
      'FOLLOWING) AS following_rows,\n' +
      '    NTILE(4) OVER (ORDER BY id) AS tile\n' +
      '    FROM scores ORDER BY id',
  );
  assert.deepEqual(
    result.columns.map(({ type }) => type),
    ['integer', 'integer', 'bigint', 'bigint', 'integer'],
  );
  assert.deepEqual(result.rows, [
    [1, 4, 3n, 1n, 1],
    [2, 3, 2n, 2n, 1],
    [3, 2, 13n, 2n, 2],
    [4, 2, 13n, 2n, 2],
    [5, 1, 5n, 2n, 3],
    [6, 5, null, 0n, 4],
  ]);
});

test('computes windows over grouped rows and preserves exact timestamp literals', async () => {
  const db = new SqlSession().register(
    'groups',
    memoryTable(
      [
        { name: 'name', type: 'string' },
        { name: 'amount', type: 'decimal' },
      ],
      [
        ['a', decimal('1.10')],
        ['a', decimal('2.20')],
        ['b', decimal('0.05')],
      ],
    ),
  );
  const result =
    await db.query(`SELECT name, SUM(SUM(amount)) OVER (ORDER BY name) AS total,
    EXTRACT(SECOND FROM TIMESTAMP '1969-12-31T23:59:59.999999999') AS seconds
    FROM groups GROUP BY name ORDER BY name`);
  assert.deepEqual(result.rows, [
    ['a', decimal('3.30'), decimal('59.999999999')],
    ['b', decimal('3.35'), decimal('59.999999999')],
  ]);
  assert.equal(
    formatTimestamp(timestamp('1970-01-01T00:59:59.999999999+01:00')),
    '1969-12-31T23:59:59.999999999Z',
  );
});

test('keeps row numbers and input order when bounding a partitioned ranking', async () => {
  const db = new SqlSession().register(
    'scores',
    memoryTable(
      [
        { name: 'id', type: 'integer' },
        { name: 'team', type: 'string' },
        { name: 'score', type: 'integer' },
      ],
      [
        [1, 'a', 7],
        [2, 'a', 9],
        [3, 'b', 2],
        [4, 'a', 9],
        [5, 'b', 3],
        [6, 'b', null],
      ],
      2,
    ),
  );
  const ranked = `WITH ranked AS (SELECT id, ROW_NUMBER() OVER (
    PARTITION BY team ORDER BY score DESC NULLS LAST
  ) AS position FROM scores)`;
  assert.deepEqual(
    (
      await db.query(
        `${ranked} SELECT id, position FROM ranked WHERE position < 3`,
      )
    ).rows,
    [
      [2, 1],
      [3, 2],
      [4, 2],
      [5, 1],
    ],
  );
  assert.deepEqual(
    (await db.query(`${ranked} SELECT id FROM ranked WHERE position = 2`))
      .rows,
    [[3], [4]],
  );
  assert.deepEqual(
    (
      await db.query(`${ranked} SELECT a.id, b.position FROM ranked a
    JOIN ranked b ON a.id + 1 = b.id WHERE a.position = 1 ORDER BY a.id`)
    ).rows,
    [
      [2, 2],
      [5, 3],
    ],
  );
});

test('validates explicit and inherited window frames by function', async () => {
  const sql = new SqlSession();
  const input = 'FROM VALUES (1), (2) AS t(x)';
  for (const call of ['ROW_NUMBER()', 'RANK()', 'DENSE_RANK()',
    'PERCENT_RANK()', 'NTILE(2)']) {
    await assert.rejects(
      sql.explain(`SELECT ${call} OVER w ${input} WINDOW w AS
        (ORDER BY x ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)`),
      { sqlCode: 'INVALID_ARGUMENT', message: /requires ROWS BETWEEN/ },
    );
  }
  await assert.rejects(
    sql.explain(`SELECT CUME_DIST() OVER
      (ORDER BY x ROWS UNBOUNDED PRECEDING) ${input}`),
    { sqlCode: 'INVALID_ARGUMENT', message: /requires RANGE BETWEEN/ },
  );
  for (const frame of [
    'ROWS BETWEEN 2 FOLLOWING AND 1 FOLLOWING',
    'ROWS BETWEEN UNBOUNDED FOLLOWING AND CURRENT ROW',
    'ROWS BETWEEN CURRENT ROW AND UNBOUNDED PRECEDING',
    'ROWS BETWEEN -1 PRECEDING AND CURRENT ROW',
    'ROWS BETWEEN 1.5 PRECEDING AND CURRENT ROW',
  ]) {
    await assert.rejects(
      sql.explain(`SELECT SUM(x) OVER (ORDER BY x ${frame}) ${input}`),
      { sqlCode: 'INVALID_ARGUMENT' },
    );
  }
  await assert.rejects(
    sql.explain(`SELECT SUM(x) OVER (ORDER BY x RANGE BETWEEN -1 PRECEDING
      AND CURRENT ROW) ${input}`),
    { sqlCode: 'INVALID_ARGUMENT', message: /RANGE offset/ },
  );
  await assert.rejects(
    sql.explain(`SELECT SUM(x) OVER (ORDER BY x, x RANGE BETWEEN 1 PRECEDING
      AND CURRENT ROW) ${input}`),
    { sqlCode: 'INVALID_ARGUMENT', message: /RANGE offset/ },
  );
  assert.deepEqual(
    (await sql.query(`SELECT SUM(value) OVER (ORDER BY day RANGE BETWEEN
      1 PRECEDING AND CURRENT ROW) FROM VALUES
      (DATE '2024-01-01', 1), (DATE '2024-01-02', 2) AS t(day, value)`)).rows,
    [[1n], [3n]],
  );
  const invalidWindowCases: readonly (readonly [string, RegExp])[] = [
    ['WINDOW w AS (ORDER BY x), w AS (ORDER BY x)', /Duplicate window/],
    ['WINDOW a AS (b), b AS (a)', /Circular window reference/],
  ];
  for (const [windows, message] of invalidWindowCases) {
    await assert.rejects(
      sql.explain(`SELECT SUM(x) OVER w ${input} ${windows}`),
      { sqlCode: 'INVALID_ARGUMENT', message },
    );
  }
  await assert.rejects(
    sql.explain(`SELECT SUM(x) OVER missing ${input}`),
    { sqlCode: 'INVALID_ARGUMENT', message: /Unknown window/ },
  );
  await assert.rejects(
    sql.explain(`SELECT SUM(x) OVER (w ORDER BY x) ${input}
      WINDOW w AS (ORDER BY x)`),
    { sqlCode: 'INVALID_ARGUMENT', message: /Window clause already defined/ },
  );
  await assert.rejects(
    sql.explain(
      'SELECT SUM(ROW_NUMBER() OVER (ORDER BY x)) OVER (ORDER BY x) ' +
        input,
    ),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /Window functions cannot be nested/,
    },
  );
  for (const call of ['LEAD(x)', 'LAG(x)']) {
    await assert.rejects(
      sql.explain(`SELECT ${call} OVER w ${input} WINDOW w AS
        (ORDER BY x ROWS UNBOUNDED PRECEDING)`),
      { sqlCode: 'INVALID_ARGUMENT', message: /does not allow a window frame/ },
    );
  }
  const { rows } = await sql.query(`SELECT
    ROW_NUMBER() OVER (ORDER BY x ROWS UNBOUNDED PRECEDING),
    CUME_DIST() OVER (ORDER BY x RANGE UNBOUNDED PRECEDING)
    ${input} ORDER BY x`);
  assert.deepEqual(rows, [[1, 0.5], [2, 1]]);
});

test('window SUM only overflows when the requested frame overflows', async () => {
  const sql = new SqlSession();
  const maxLong = '9223372036854775807';
  const integerFrames = `FROM VALUES (1, ${maxLong}L), (2, 1L) AS t(id, value)`;
  assert.deepEqual(
    (await sql.query(`SELECT SUM(value) OVER (ORDER BY id ROWS BETWEEN
      CURRENT ROW AND CURRENT ROW) ${integerFrames} ORDER BY id`)).rows,
    [[9223372036854775807n], [1n]],
  );
  await assert.rejects(sql.query(`SELECT SUM(value) OVER (ORDER BY id ROWS
    BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) ${integerFrames}`), {
    sqlCode: 'NUMERIC_OUT_OF_RANGE',
  });

  const maxDecimal = '99999999999999999999999999999999999999';
  const decimalFrames =
    `FROM VALUES (1, CAST('${maxDecimal}' AS DECIMAL(38, 0))), ` +
    '(2, CAST(1 AS DECIMAL(38, 0))) AS t(id, value)';
  assert.deepEqual(
    (await sql.query(`SELECT SUM(value) OVER (ORDER BY id ROWS BETWEEN
      CURRENT ROW AND CURRENT ROW) ${decimalFrames} ORDER BY id`)).rows,
    [[decimal(maxDecimal)], [decimal('1')]],
  );
  await assert.rejects(sql.query(`SELECT SUM(value) OVER (ORDER BY id ROWS
    BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) ${decimalFrames}`), {
    sqlCode: 'NUMERIC_OUT_OF_RANGE',
  });
});

test('navigates across partitions with null treatment and frame values', async () => {
  const sql = new SqlSession();
  const result = await sql.query(`SELECT id,
      LAG(value) IGNORE NULLS OVER (ORDER BY id),
      LEAD(value) IGNORE NULLS OVER (ORDER BY id),
      LEAD(value, 2, -1) OVER (ORDER BY id),
      NTH_VALUE(value, 2) IGNORE NULLS OVER (ORDER BY id
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
    FROM VALUES (1, 10), (2, NULL), (3, 30), (4, NULL), (5, 50) AS t(id, value)
    ORDER BY id`);
  assert.deepEqual(result.rows, [
    [1, null, 30, 30, null],
    [2, 10, 30, null, null],
    [3, 10, 50, 50, 30],
    [4, 30, 50, -1, 30],
    [5, 30, null, -1, 30],
  ]);
});

test('handles zero and negative navigation offsets across a full partition', async () => {
  const sql = new SqlSession();
  const result = await sql.query(`SELECT id,
      LAG(value, 0) OVER (ORDER BY id),
      LEAD(value, -1) OVER (ORDER BY id),
      LAG(value, 1, -1) OVER (ORDER BY id),
      LEAD(value, 1, -1) OVER (ORDER BY id),
      FIRST_VALUE(value) OVER ()
    FROM VALUES (1, 10), (2, 20), (3, 30) AS t(id, value)
    ORDER BY id`);
  assert.deepEqual(result.rows, [
    [1, 10, null, -1, 20, 10],
    [2, 20, 10, 10, 30, 10],
    [3, 30, 20, 20, -1, 10],
  ]);
});

test('evaluates a large multi-key partition cooperatively', async () => {
  const db = new SqlSession().register('window_rows', memoryTable(
    [
      { name: 'id', type: 'integer' },
      { name: 'bucket', type: 'integer' },
      { name: 'salt', type: 'integer' },
      { name: 'value', type: 'integer' },
    ],
    Array.from({ length: 1_024 }, (_row, id) => [id, 0, 7, 1]),
  ));
  const result = await db.query(
    'SELECT id, SUM(value) OVER (PARTITION BY bucket, salt ORDER BY id ' +
      'ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running ' +
      'FROM window_rows ORDER BY id',
    { signal: new AbortController().signal },
  );
  assert.equal(result.rows.length, 1_024);
  assert.deepEqual(result.rows[0], [0, 1n]);
  assert.deepEqual(result.rows[1_023], [1_023, 1_024n]);

  const ranked = await db.query(`
    WITH ranked AS (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY id ORDER BY id) AS position
      FROM window_rows
    )
    SELECT id, position FROM ranked WHERE position <= 1 ORDER BY id
  `, { signal: new AbortController().signal });
  assert.equal(ranked.rows.length, 1_024);
  assert.deepEqual(ranked.rows[0], [0, 1]);
  assert.deepEqual(ranked.rows[1_023], [1_023, 1]);

  const unbounded = await db.query(`
    SELECT id, ROW_NUMBER() OVER (PARTITION BY bucket, salt ORDER BY id),
      SUM(value) OVER (PARTITION BY bucket, salt ORDER BY id)
    FROM window_rows ORDER BY id
  `, { signal: new AbortController().signal });
  assert.equal(unbounded.rows.length, 1_024);
  assert.deepEqual(unbounded.rows[0], [0, 1, 1n]);
  assert.deepEqual(unbounded.rows[1_023], [1_023, 1_024, 1_024n]);

  const peers = await db.query(
    'SELECT RANK() OVER (PARTITION BY salt ORDER BY bucket) AS rank ' +
      'FROM window_rows',
    { signal: new AbortController().signal },
  );
  assert.equal(peers.rows.length, 1_024);
  assert.deepEqual(peers.rows[0], [1]);
  assert.deepEqual(peers.rows[1_023], [1]);
});

test('covers single-row ranks, oversized tiles, and invalid non-aggregate clauses', async () => {
  const sql = new SqlSession();
  assert.deepEqual(
    (await sql.query(`SELECT PERCENT_RANK() OVER (ORDER BY x),
      CUME_DIST() OVER (ORDER BY x), NTILE(4) OVER (ORDER BY x)
      FROM VALUES (1) AS t(x)`)).rows,
    [[0, 1, 1]],
  );
  assert.deepEqual(
    (await sql.query(`SELECT NTILE(8) OVER (ORDER BY x)
      FROM VALUES (1), (2), (3) AS t(x)`)).rows,
    [[1], [2], [3]],
  );
  await assert.rejects(
    sql.explain(
      'SELECT ROW_NUMBER() IGNORE NULLS OVER (ORDER BY x) ' +
        'FROM VALUES (1) AS t(x)',
    ),
    { sqlCode: 'INVALID_ARGUMENT', message: /does not take IGNORE NULLS/ },
  );
  await assert.rejects(
    sql.explain(
      'SELECT ROW_NUMBER() FILTER (WHERE x > 0) OVER (ORDER BY x) ' +
        'FROM VALUES (1) AS t(x)',
    ),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /FILTER and DISTINCT require an aggregate/,
    },
  );
  await assert.rejects(
    sql.explain(
      'SELECT NTH_VALUE(x, 0) OVER (ORDER BY x) FROM VALUES (1) AS t(x)',
    ),
    { sqlCode: 'INVALID_ARGUMENT', message: /integer >= 1/ },
  );
  for (const call of [
    'ROW_NUMBER(1)',
    'LEAD(x, 1, 2, 3)',
    'NTH_VALUE(x)',
  ]) {
    await assert.rejects(
      sql.explain(
        `SELECT ${call} OVER (ORDER BY x) FROM VALUES (1) AS t(x)`,
      ),
      { sqlCode: 'INVALID_ARGUMENT', message: /Invalid arguments/ },
    );
  }
  assert.deepEqual(
    (await sql.query(`SELECT NTH_VALUE(x, 1) OVER (ORDER BY x ROWS BETWEEN
      1 FOLLOWING AND 1 FOLLOWING) FROM VALUES (1), (2) AS t(x) ORDER BY x`))
      .rows,
    [[2], [null]],
  );
});
