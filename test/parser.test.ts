import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqlSession, SqlSyntaxError, date, decimal, memoryTable } from '../src/index.ts';

test('reads signed integer and decimal literals without rounding through Number', async () => {
  const db = new SqlSession();
  const result = await db.query(
    'SELECT 9007199254740993 AS id, -9223372036854775808 AS floor, ' +
    '12345678901234567890.012345678901234567 AS amount, .000000000000000001E-2 AS factor',
  );
  assert.deepEqual(result.rows, [[
    9_007_199_254_740_993n,
    -9_223_372_036_854_775_808n,
    decimal('12345678901234567890.012345678901234567'),
    decimal('0.00000000000000000001'),
  ]]);
  assert.deepEqual(result.columns.map(({ type }) => type), ['bigint', 'bigint', 'decimal', 'decimal']);
});

test('compares exponent-form parameters consistently in equality and IN', async () => {
  const db = new SqlSession().register('orders', memoryTable([
    { name: 'id', type: 'bigint' }, { name: 'amount', type: 'decimal' },
  ], [
    [9_007_199_254_740_992n, decimal('1.00')],
    [9_007_199_254_740_993n, decimal('12345678901234567890.01')],
  ]));
  const result = await db.query(
    'SELECT id, amount = $2, $3 = 1e-8, $3 IN (1e-8), $3 NOT IN (1e-8) FROM orders WHERE id = $1',
    { parameters: [9_007_199_254_740_993n, decimal('12345678901234567890.01'), 1e-8] },
  );
  assert.deepEqual(result.rows, [[9_007_199_254_740_993n, true, true, true, false]]);
  await assert.rejects(db.query('SELECT $2', { parameters: [1] }), /Missing SQL parameter \$2/);
});

test('applies explicit decimal precision, scale, and rounding', async () => {
  const db = new SqlSession();
  const result = await db.query(
    'SELECT 12345678901234567890.125::DECIMAL(22,2), CAST(-1.225 AS DECIMAL(3,2)), ' +
    'CAST(0.001 AS NUMERIC(5,4)), DATE \'2024-02-29\'',
  );
  assert.deepEqual(result.rows, [[
    decimal('12345678901234567890.13'), decimal('-1.23'), decimal('0.0010'), date('2024-02-29'),
  ]]);
  await assert.rejects(db.query('SELECT 99.995::DECIMAL(4,2)'), /Decimal exceeds target precision/);
});

test('honors arithmetic and SQL predicate precedence', async () => {
  const result = await new SqlSession().query(
    'SELECT 2 + 3 * 4, (2 + 3) * 4, -2 * 3, 9 % 4 + 1, -3 * 0, -3 % 3, ' +
    'NOT 2 BETWEEN 1 AND 3, 5 BETWEEN 2 + 1 AND 3 * 2 AND FALSE, ' +
    'TRUE OR FALSE AND FALSE, NOT FALSE AND NULL, 2 NOT IN (1, NULL), NULL IS NOT TRUE',
  );
  assert.deepEqual(result.rows, [[14, 20, -6, 2, 0, 0, false, false, true, null, null, true]]);
});

test('keeps keyword identifiers and SQL text inside quotes and comments distinct', async () => {
  const db = new SqlSession().register('Sales."Archive"', memoryTable([
    { name: 'SALE"ID', type: 'integer' }, { name: 'select', type: 'string' },
  ], [[7, "O'Brien"]]));
  const result = await db.query([
    '-- A leading comment',
    'SELECT s."SALE""ID" AS "Id", s."select" AS "Value",',
    '  $tag$O\'Brien -- ; /* literal text */$tag$ AS body',
    'FROM "Sales"."""Archive""" AS s',
    '/* outer /* nested */ still a comment */ WHERE s."select" = \'O\'\'Brien\'; -- trailing comment',
  ].join('\n'));
  assert.deepEqual(result.columns.map(({ name }) => name), ['Id', 'Value', 'body']);
  assert.deepEqual(result.rows, [[7, "O'Brien", "O'Brien -- ; /* literal text */"]]);
});

test('supports escape strings, contextual aliases, and empty statement delimiters', async () => {
  const sql = ";; SELECT E'first\\nsecond\\tthird' AS NULLS, $01 AS value;;";
  const result = await new SqlSession().query(sql, { parameters: [42] });
  assert.deepEqual(result.columns.map(({ name }) => name), ['nulls', 'value']);
  assert.deepEqual(result.rows, [['first\nsecond\tthird', 42]]);
});

test('binds schema-qualified columns to the registered schema', async () => {
  const db = new SqlSession().register('lake.orders', memoryTable([
    { name: 'id', type: 'integer' },
  ], [[3]]));
  assert.deepEqual((await db.query('SELECT lake.orders.id FROM lake.orders')).rows, [[3]]);
  await assert.rejects(db.query('SELECT foreign_schema.orders.id FROM lake.orders'), /column/i);
});

test('preserves derived VALUES aliases, DISTINCT, ordinals, and parameterized pagination', async () => {
  const result = await new SqlSession().query(
    'SELECT DISTINCT unit AS value FROM (VALUES (3), (NULL), (2), (2), (1)) AS t(unit) ' +
    'ORDER BY 1 DESC NULLS LAST LIMIT $1 OFFSET $2',
    { parameters: [2, 1] },
  );
  assert.deepEqual(result.rows, [[2], [1]]);
});

test('scopes named CTE columns and detects duplicate CTEs in an inner scope', async () => {
  const db = new SqlSession();
  const result = await db.query('WITH x(id) AS (VALUES (1)) SELECT (WITH x(id) AS (VALUES (2)) SELECT id FROM x) AS id');
  assert.deepEqual(result.rows, [[2]]);
  await assert.rejects(
    db.query('WITH x AS (SELECT 1) SELECT (WITH x AS (SELECT 2), x AS (SELECT 3) SELECT * FROM x)'),
    /duplicate CTE/i,
  );
});

test('reports syntax errors with precise source locations', async () => {
  const db = new SqlSession();
  await assert.rejects(db.query('SELECT 1,\n  FROM orders'), (error: unknown) => {
    assert(error instanceof SqlSyntaxError);
    assert.equal(error.offset, 12);
    assert.equal(error.line, 2);
    assert.equal(error.column, 3);
    assert.match(error.message, /Expected an expression/);
    return true;
  });
  await assert.rejects(db.query("SELECT 'unterminated"), /Unterminated string at line 1, column 8/);
  await assert.rejects(db.query('SELECT 1 /* unterminated'), /Unterminated block comment at line 1, column 10/);
  await assert.rejects(db.query('SELECT 1; SELECT 2'), /Expected the end of the SQL statement/);
  await assert.rejects(db.query('SELECT $1foo', { parameters: [1] }), SqlSyntaxError);
});
