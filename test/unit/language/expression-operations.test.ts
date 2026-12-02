import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqlSession } from '../../../src/index.ts';
import { decimal } from '../../../src/values/values.ts';

test('evaluates unary predicates, NULLs, and BETWEEN bounds', async () => {
  const { rows } = await new SqlSession().query(
    'SELECT +4, -3, NOT NULL, TRUE IS FALSE, NULL IS NOT FALSE, ' +
      'NULL IS NOT TRUE, TRUE IS NOT FALSE, 2 BETWEEN 1 AND 3, ' +
      '0 NOT BETWEEN 1 AND 3, NULL BETWEEN 1 AND 3, ' +
      '2 BETWEEN NULL AND 3, 2 BETWEEN 1 AND NULL',
  );
  assert.deepEqual(rows, [[
    4,
    -3,
    null,
    false,
    true,
    true,
    true,
    true,
    true,
    null,
    null,
    null,
  ]]);

  const arithmetic = await new SqlSession().query(
    'SELECT +amount, -amount FROM (VALUES (3), (5)) values_table(amount)',
  );
  assert.deepEqual(arithmetic.rows, [[3, -3], [5, -5]]);
  const floating = await new SqlSession().query(
    'SELECT -amount FROM (VALUES (CAST(3.5 AS DOUBLE))) values_table(amount)',
  );
  assert.deepEqual(floating.rows, [[-3.5]]);

  const predicates = await new SqlSession().query(
    'SELECT value IS TRUE, value IS FALSE, value IS NOT FALSE ' +
      'FROM (VALUES (TRUE), (FALSE), (NULL)) flags(value)',
  );
  assert.deepEqual(predicates.rows, [
    [true, false, true],
    [false, true, false],
    [false, false, true],
  ]);
  const nullChecks = await new SqlSession().query(
    'SELECT value IS NULL, value IS NOT NULL ' +
      'FROM (VALUES (NULL), (1)) flags(value)',
  );
  assert.deepEqual(nullChecks.rows, [[true, false], [false, true]]);
});

test('evaluates searched and simple CASE expressions with null branches', async () => {
  const { rows } = await new SqlSession().query(
    'SELECT CASE WHEN NULL THEN 1 WHEN TRUE THEN 2 ELSE 3 END, ' +
      'CASE 2 WHEN 1 THEN 10 WHEN 2 THEN 20 ELSE 30 END, ' +
      'CASE WHEN FALSE THEN 1 END',
  );
  assert.deepEqual(rows, [[2, 20, null]]);
});

test('extracts date and timestamp parts and reuses repeated date parts', async () => {
  const { rows } = await new SqlSession().query(
    'SELECT EXTRACT(YEAR FROM d), EXTRACT(MONTH FROM d), ' +
      'EXTRACT(HOUR FROM d), EXTRACT(MINUTE FROM d), ' +
      'EXTRACT(DAY FROM d), ' +
      'EXTRACT(SECOND FROM d) FROM (VALUES ' +
      "(DATE '2024-02-03'), (DATE '2024-02-03')) dates(d)",
  );
  assert.deepEqual(rows, [
    [2024, 2, 0, 0, 3, decimal(0n, 9)],
    [2024, 2, 0, 0, 3, decimal(0n, 9)],
  ]);

  const epochs = await new SqlSession().query(
    "SELECT EXTRACT(EPOCH FROM DATE '1970-01-02'), " +
      "EXTRACT(EPOCH FROM TIMESTAMP '1970-01-01 00:00:01')",
  );
  assert.deepEqual(epochs.rows, [[
    decimal(86_400_000n, 3), decimal(1_000_000_000n, 9),
  ]]);

  const seconds = await new SqlSession().query(
    "SELECT EXTRACT(SECOND FROM t), EXTRACT(MONTH FROM i) FROM " +
      "(VALUES (TIMESTAMP '2024-02-03 04:05:06.123456789', " +
      "INTERVAL '1-02' YEAR TO MONTH)) parts(t, i)",
  );
  assert.deepEqual(seconds.rows, [[decimal('6.123456789'), 2]]);

  await assert.rejects(
    new SqlSession().query("SELECT EXTRACT(EPOCH FROM 1)"),
    { sqlCode: 'INVALID_ARGUMENT', message: /expects a date or timestamp/ },
  );
  await assert.rejects(
    new SqlSession().query("SELECT EXTRACT(WEEK FROM DATE '2024-01-01')"),
    { sqlCode: 'UNSUPPORTED_FEATURE', message: /Unsupported EXTRACT field/ },
  );
  await assert.rejects(
    new SqlSession().query('SELECT EXTRACT(YEAR FROM 1)'),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /expects a date, timestamp or interval/,
    },
  );
  const nullPart = await new SqlSession().query(
    'SELECT EXTRACT(YEAR FROM CAST(NULL AS DATE))',
  );
  assert.deepEqual(nullPart.rows, [[null]]);
});

test('handles substring positions and optional lengths by Unicode character', async () => {
  const { rows } = await new SqlSession().query(
    "SELECT SUBSTRING('😀abcdef' FROM -3 FOR 2), " +
      "SUBSTRING('😀abcdef' FROM 2), SUBSTRING('abc' FROM 0 FOR 2), " +
      'SUBSTRING(NULL FROM 1)',
  );
  assert.deepEqual(rows, [['de', 'abcdef', 'ab', null]]);
  await assert.rejects(
    new SqlSession().query(
      'SELECT SUBSTRING(value) FROM (VALUES (1)) input(value)',
    ),
    { sqlCode: 'INVALID_ARGUMENT', message: /SUBSTRING expects a string/ },
  );
});

test('binds rounded floating scales and propagates null scale values', async () => {
  const { rows } = await new SqlSession().query(
    'SELECT FLOOR(CAST(1.239 AS DOUBLE), 2), ' +
      'CEIL(CAST(1.231 AS DOUBLE), 2), ' +
      'ROUND(CAST(1.235 AS DOUBLE), 2), ' +
      'ROUND(1.23, CAST(NULL AS INTEGER))',
  );
  assert.deepEqual(rows, [[decimal('1.23'), decimal('1.24'), 1.24, null]]);
  const roundedColumn = await new SqlSession().query(
    'SELECT ROUND(value, 2) FROM (VALUES (CAST(1.235 AS DOUBLE))) v(value)',
  );
  assert.deepEqual(roundedColumn.rows, [[1.24]]);

  await assert.rejects(
    new SqlSession().query('SELECT FLOOR(1.23, CAST(NULL AS INTEGER))'),
    { sqlCode: 'INVALID_ARGUMENT', message: /scale must be non-null/ },
  );

  await assert.rejects(
    new SqlSession().query(
      'SELECT FLOOR(value, scale) FROM (VALUES (1.2, 1)) v(value, scale)',
    ),
    { sqlCode: 'INVALID_ARGUMENT', message: /scale must be constant/ },
  );
});

test('evaluates conditional scalar calls and reports unsupported call forms', async () => {
  const { rows } = await new SqlSession().query(
    'SELECT NVL(NULL, 1), IFNULL(NULL, 2), COALESCE(NULL, NULL, 3), ' +
      'COALESCE(NULL, NULL), NULLIF(NULL, 1), NULLIF(1, 1), ' +
      'NULLIF(1, 2), IF(NULL, 4, 5)',
  );
  assert.deepEqual(rows, [[1, 2, 3, null, null, null, 1, 5]]);

  const sql = new SqlSession();
  const invalidCalls: readonly (readonly [string, RegExp])[] = [
    ['SELECT COALESCE()', /Invalid arguments for COALESCE/],
    ['SELECT IF(TRUE, 1)', /IF expects three arguments/],
    ['SELECT GROUPING(1)', /requires GROUPING SETS/],
    ['SELECT ABS(DISTINCT 1)', /DISTINCT and FILTER/],
    ['SELECT ABS(1) IGNORE NULLS', /Null treatment requires/],
  ];
  for (const [query, message] of invalidCalls) {
    await assert.rejects(
      sql.query(query), { sqlCode: 'INVALID_ARGUMENT', message },
    );
  }
  await assert.rejects(
    sql.query('SELECT UNKNOWN_FUNCTION(1)'),
    { sqlCode: 'UNSUPPORTED_FEATURE', message: /Unsupported call/ },
  );
});
