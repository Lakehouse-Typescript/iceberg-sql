import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decimal, memorySource, SqlSession } from '../../../src/index.ts';

test('preserves SQL double comparison behavior for scanned rows', async () => {
  const sql = new SqlSession().register(
    'double_values',
    memorySource(
      [{ name: 'value', type: 'double' }],
      [[-0], [0], [Number.NaN], [Infinity], [-Infinity], [1e308]],
    ),
  );

  const zeros = await sql.query(
    'SELECT value FROM double_values WHERE value = 0',
  );
  assert.equal(zeros.rows.length, 2);
  assert.equal(Object.is(zeros.rows[0]?.[0], -0), true);
  assert.equal(Object.is(zeros.rows[1]?.[0], 0), true);

  assert.deepEqual(
    (await sql.query(
      'SELECT value FROM double_values WHERE value < 0',
    )).rows,
    [[-Infinity]],
  );
  const above = await sql.query(
    'SELECT value FROM double_values WHERE value > 1e308',
  );
  assert.equal(above.rows.length, 2);
  assert.equal(Number.isNaN(above.rows[0]?.[0]), true);
  assert.equal(above.rows[1]?.[0], Infinity);
});

test('keeps integer CASE and IF branches wide for later decimal arithmetic', async () => {
  const result = await new SqlSession().query(`
    SELECT
      CASE WHEN true THEN 1 ELSE 2 END AS case_value,
      IF(true, 1, 2) AS if_value,
      CASE WHEN true THEN 1 ELSE 2 END /
        CAST(3.00 AS DECIMAL(3, 2)) AS quotient
  `);
  assert.deepEqual(
    result.columns.map(({ type }) => type),
    ['integer', 'integer', 'decimal'],
  );
  assert.equal(result.columns[2]?.icebergType, 'decimal(18,6)');
  assert.deepEqual(result.rows, [[1, 1, decimal('0.333333')]]);
});

test('infers try_divide scale from both decimal operands', async () => {
  const result = await new SqlSession().query(`
    SELECT try_divide(
      CAST(1.00 AS DECIMAL(3, 2)),
      CAST(3.00 AS DECIMAL(3, 2))
    ) AS quotient
  `);
  assert.equal(result.columns[0]?.icebergType, 'decimal(9,6)');
  assert.deepEqual(result.rows, [[decimal('0.333333')]]);
});

test('returns Spark decimal precision for AVG over DECIMAL(38,18)', async () => {
  const sql = new SqlSession().register(
    'wide_decimal_values',
    memorySource(
      [{ name: 'value', type: 'decimal', icebergType: 'decimal(38,18)' }],
      [
        [decimal('1.000000000000000000')],
        [decimal('1.000000000000000000')],
      ],
    ),
  );
  const result = await sql.query('SELECT AVG(value) FROM wide_decimal_values');
  assert.equal(result.columns[0]?.icebergType, 'decimal(38,22)');
  assert.deepEqual(
    result.rows,
    [[decimal('1.0000000000000000000000')]],
  );
});

test('matches Unicode simple case folds for (?iu) regexes', async () => {
  const { rows } = await new SqlSession().query(`
    SELECT
      REGEXP_LIKE('İ', r'(?iu)i'),
      REGEXP_LIKE('ı', r'(?iu)I'),
      REGEXP_LIKE('ſ', r'(?iu)S'),
      REGEXP_LIKE('ς', r'(?iu)Σ'),
      REGEXP_LIKE('K', r'(?iu)k')
  `);
  assert.deepEqual(rows, [[true, true, true, true, true]]);
});

test('preserves decimal types in LAG, LEAD, and NTH_VALUE results', async () => {
  const sql = new SqlSession().register(
    'decimal_values',
    memorySource(
      [{ name: 'value', type: 'decimal', icebergType: 'decimal(5,2)' }],
      [[decimal('1.20')], [decimal('2.30')], [decimal('3.40')]],
    ),
  );
  const result = await sql.query(`
    SELECT
      LAG(value) OVER (ORDER BY value),
      LEAD(value, 1, CAST(0 AS DECIMAL(5, 2))) OVER (ORDER BY value),
      NTH_VALUE(value, 2) OVER (
        ORDER BY value ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
      )
    FROM decimal_values ORDER BY value
  `);
  assert.deepEqual(
    result.columns.map(({ type, icebergType }) => [type, icebergType]),
    [
      ['decimal', 'decimal(5,2)'],
      ['decimal', 'decimal(5,2)'],
      ['decimal', 'decimal(5,2)'],
    ],
  );
  assert.deepEqual(result.rows, [
    [null, decimal('2.30'), decimal('2.30')],
    [decimal('1.20'), decimal('3.40'), decimal('2.30')],
    [decimal('2.30'), decimal('0.00'), decimal('2.30')],
  ]);
});

test('uses hash joins for CAST and other deterministic expression keys', async () => {
  const sql = new SqlSession();
  const queries = [
    {
      sql: `
        SELECT l.id, r.id
        FROM (VALUES (1), (2)) l(id)
        LEFT JOIN (VALUES (1), (3)) r(id)
          ON CAST(l.id AS STRING) = CAST(r.id AS STRING)
      `,
      rows: [[1, 1], [2, null]],
    },
    {
      sql: `
        SELECT l.id, r.id
        FROM (VALUES (1), (2)) l(id)
        LEFT JOIN (VALUES (1), (3)) r(id)
          ON CAST(l.id + 1 AS STRING) = CAST(r.id + 1 AS STRING)
      `,
      rows: [[1, 1], [2, null]],
    },
  ];
  for (const { sql: query, rows } of queries) {
    assert.deepEqual((await sql.query(query)).rows, rows);
    const plan = JSON.stringify(await sql.explain(query));
    assert.match(plan, /"operator":"HashJoin"/);
    assert.doesNotMatch(plan, /NestedLoopJoin/);
  }
});
