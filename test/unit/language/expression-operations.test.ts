import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  requireBigint,
  requireValue,
} from '../../../src/shared/require-value.ts';
import { SqlSession } from '../../../src/index.ts';
import { decimal } from '../../../src/values/values.ts';
import {
  interval,
  makeCalendarInterval,
} from '../../../src/values/interval.ts';
import {
  expressionFieldType,
  expressionType,
} from '../../../src/expression/expression-types.ts';
import type {
  ExpressionContext,
} from '../../../src/expression/expression-context.ts';
import type { Expr, ExprRef } from '../../../src/parser/ast.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import {
  columnAccess,
  columnIndex,
  findColumnAccess,
  findColumnIndex,
  matchesQualifier,
  readColumn,
  readFields,
  referencePath,
  structField,
  unknownColumn,
} from '../../../src/expression/expression-columns.ts';
import {
  compileExpression,
  compileColumnExpression,
  decimalExpressionType,
  type ScopeColumn,
} from '../../../src/expression/expression.ts';
import { orderedStruct } from '../../../src/values/struct-order.ts';

function parsedExpression(sql: string): Expr {
  const statement = parseSql(`SELECT ${sql}`);
  assert.equal(statement.type, 'select');
  const selected = statement.columns[0]?.expr;
  assert(selected);
  return selected;
}

test('checks required values and bigint inputs', () => {
  assert.equal(requireValue(null, 'Value may be null'), null);
  assert.equal(requireValue(0, 'Expected zero'), 0);
  assert.equal(requireBigint(2n), 2n);
  assert.throws(() => requireValue(undefined, 'Missing value'), {
    sqlCode: 'INTERNAL_ERROR',
  });
  assert.throws(() => requireBigint(2), {
    sqlCode: 'INTERNAL_ERROR',
  });
  assert.throws(
    () => requireValue(undefined, 'Missing column', 'COLUMN_NOT_FOUND'),
    { sqlCode: 'COLUMN_NOT_FOUND' },
  );
});

test('infers Iceberg field types for native collection constructors', () => {
  const context: ExpressionContext = { columns: [], parameters: [] };
  assert.deepEqual(
    expressionFieldType(parsedExpression('array(1, 2)'), context),
    { type: 'list', element: 'int', 'element-required': false },
  );
  assert.deepEqual(
    expressionFieldType(parsedExpression('sequence(1, 2)'), context),
    { type: 'list', element: 'int', 'element-required': true },
  );
  assert.deepEqual(
    expressionFieldType(parsedExpression("struct(1, 'x')"), context),
    {
      type: 'struct',
      fields: [
        { name: 'col1', type: 'int' },
        { name: 'col2', type: 'string' },
      ],
    },
  );
  assert.deepEqual(
    expressionFieldType(parsedExpression('struct()'), context),
    { type: 'struct', fields: [] },
  );
  assert.equal(
    expressionFieldType(parsedExpression('array()'), context),
    undefined,
  );
  assert.equal(
    expressionFieldType(parsedExpression('struct(1, NULL)'), context),
    undefined,
  );
  assert.deepEqual(
    expressionFieldType(
      parsedExpression("named_struct('id', 1, 'name', 'User01')"), context,
    ),
    {
      type: 'struct',
      fields: [
        { name: 'id', type: 'int' },
        { name: 'name', type: 'string' },
      ],
    },
  );
  assert.equal(
    expressionFieldType(parsedExpression("named_struct('id')"), context),
    undefined,
  );
  assert.deepEqual(
    expressionFieldType(parsedExpression("map('id', 1)"), context),
    { type: 'map', key: 'string', value: 'int', 'value-required': false },
  );
  assert(expressionFieldType(parsedExpression('map()'), context) === undefined);
  assert.deepEqual(
    expressionFieldType(parsedExpression('array_remove(array(1), 1)'), context),
    { type: 'list', element: 'int', 'element-required': false },
  );
  assert.equal(
    expressionFieldType(parsedExpression('current_timestamp'), context),
    'timestamptz',
  );
  const currentTimestamp = compileExpression(
    parsedExpression('current_timestamp'), context,
  )([]);
  assert(currentTimestamp && typeof currentTimestamp === 'object');
  assert.equal(currentTimestamp.kind, 'timestamp');

  const reference: ExprRef = { type: 'ref', name: 'amount' };
  const boundContext: ExpressionContext = {
    columns: [],
    parameters: [],
    referenceFieldTypes: new Map([[reference, 'long']]),
  };
  assert.equal(expressionFieldType(reference, boundContext), 'long');
});

test('rejects out-of-range numeric literals and scalar subscripts', () => {
  const context: ExpressionContext = { columns: [], parameters: [] };
  assert.throws(
    () => compileExpression(parsedExpression('1e999'), context),
    { sqlCode: 'NUMERIC_OUT_OF_RANGE' },
  );
  const unknownContext: ExpressionContext = {
    columns: [{ name: 'value', type: 'unknown' }],
    parameters: [],
  };
  const subscript = compileExpression(
    parsedExpression('value[1]'), unknownContext,
  );
  assert.throws(() => subscript([1]), { sqlCode: 'INVALID_ARGUMENT' });
});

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
  assert.deepEqual(
    (await new SqlSession().query("SELECT -INTERVAL '2' DAY")).rows,
    [[interval(-172_800_000_000n, 'interval day')]],
  );
  const negatedCalendar = compileExpression(
    parsedExpression('-value'),
    { columns: [{ name: 'value', type: 'unknown' }], parameters: [] },
  );
  assert.deepEqual(
    negatedCalendar([makeCalendarInterval(1n, 2n, 3n)]),
    makeCalendarInterval(-1n, -2n, -3n),
  );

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

test('evaluates DIV across decimals, intervals, nulls, and range errors', async () => {
  const db = new SqlSession();
  const result = await db.query(
    'SELECT 9 DIV 2, -9 DIV 2, 1.9 DIV 0.5, NULL DIV 2, ' +
      'INTERVAL 3 MONTH DIV INTERVAL 2 MONTH, ' +
      'INTERVAL 3 DAY DIV INTERVAL 2 DAY',
  );
  assert.deepEqual(result.rows, [[4n, -4n, 3n, null, 1n, 1n]]);

  await assert.rejects(db.query('SELECT 1 DIV 0'), {
    sqlCode: 'DIVISION_BY_ZERO',
  });
  await assert.rejects(
    db.query('SELECT INTERVAL 1 DAY DIV 2'),
    /DIV expects integral, decimal, or compatible interval arguments/,
  );
  await assert.rejects(
    db.query('SELECT INTERVAL 1 DAY DIV INTERVAL 0 DAY'),
    { sqlCode: 'DIVISION_BY_ZERO' },
  );
  await assert.rejects(db.query('SELECT 9223372036854775808 DIV 1'), {
    sqlCode: 'NUMERIC_OUT_OF_RANGE',
  });
});

test('evaluates searched and simple CASE expressions with null branches', async () => {
  const { rows } = await new SqlSession().query(
    'SELECT CASE WHEN NULL THEN 1 WHEN TRUE THEN 2 ELSE 3 END, ' +
      'CASE 2 WHEN 1 THEN 10 WHEN 2 THEN 20 ELSE 30 END, ' +
      'CASE 1 WHEN CAST(1 AS DECIMAL(2, 0)) THEN 40 ELSE 50 END, ' +
      'CASE CAST(1 AS FLOAT) WHEN 1 THEN 60 ELSE 70 END, ' +
      'CASE WHEN FALSE THEN 1 END',
  );
  assert.deepEqual(rows, [[2, 20, 40, 60, null]]);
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
    [2024, 2, 0, 0, 3, decimal(0n, 6)],
    [2024, 2, 0, 0, 3, decimal(0n, 6)],
  ]);

  const epochs = await new SqlSession().query(
    "SELECT EXTRACT(EPOCH FROM DATE '1970-01-02'), " +
      "EXTRACT(EPOCH FROM TIMESTAMP '1970-01-01 00:00:01')",
  );
  assert.deepEqual(epochs.rows, [[
    decimal(86_400_000n, 3), decimal(1_000_000_000n, 9),
  ]]);

  const seconds = await new SqlSession().query(
    'SELECT EXTRACT(SECOND FROM t), EXTRACT(MONTH FROM i), ' +
      'EXTRACT(HOUR FROM t), EXTRACT(MINUTE FROM t), ' +
      'EXTRACT(YEAR FROM t), EXTRACT(MONTH FROM t) FROM ' +
      "(VALUES (TIMESTAMP '2024-02-03 04:05:06.123456789', " +
      "INTERVAL '1-02' YEAR TO MONTH)) parts(t, i)",
  );
  assert.deepEqual(seconds.rows, [[
    decimal('6.123456'), 2, 4, 5, 2024, 2,
  ]]);

  await assert.rejects(
    new SqlSession().query("SELECT EXTRACT(EPOCH FROM 1)"),
    { sqlCode: 'INVALID_ARGUMENT', message: /expects a date or timestamp/ },
  );
  assert.deepEqual(
    (await new SqlSession().query(
      "SELECT EXTRACT(WEEK FROM DATE '2024-01-01')",
    )).rows,
    [[1]],
  );
  const calendarParts = await new SqlSession().query(
    'SELECT EXTRACT(QUARTER FROM d), EXTRACT(DOW FROM d), ' +
      'EXTRACT(DAYOFWEEK FROM d), EXTRACT(ISODOW FROM d), ' +
      'EXTRACT(DAYOFWEEK_ISO FROM d), EXTRACT(DOY FROM d), ' +
      'EXTRACT(DAYOFYEAR FROM d), EXTRACT(WEEK FROM t), ' +
      'EXTRACT(QUARTER FROM t), EXTRACT(DOW FROM t), ' +
      'EXTRACT(ISODOW FROM t), EXTRACT(DOY FROM t), EXTRACT(DAY FROM t) ' +
      "FROM (VALUES (DATE '2024-02-29', TIMESTAMP '2024-02-29 23:07:08')) " +
      'parts(d, t)',
  );
  assert.deepEqual(calendarParts.rows, [[
    1, 5, 5, 4, 4, 60, 60, 9, 1, 5, 4, 60, 29,
  ]]);
  await assert.rejects(
    new SqlSession().query("SELECT EXTRACT(DOW FROM INTERVAL '1' DAY)"),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /Cannot extract dow from an interval/,
    },
  );
  await assert.rejects(
    new SqlSession().query(
      "SELECT EXTRACT(MILLISECOND FROM DATE '2024-02-29')",
    ),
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
      "SUBSTRING('abc' FOR 2), SUBSTRING(NULL FROM 1)",
  );
  assert.deepEqual(rows, [['de', 'abcdef', 'ab', 'ab', null]]);
  const dynamic = compileExpression(
    parsedExpression('SUBSTRING(value FOR 2)'),
    { columns: [{ name: 'value', type: 'unknown' }], parameters: [] },
  );
  assert.equal(dynamic([123n]), '12');
  const numeric = await new SqlSession().query(
    'SELECT SUBSTRING(CAST(12.5 AS DOUBLE) FROM 1), ' +
      'SUBSTRING(CAST(1.23456789 AS FLOAT) FROM 1)',
  );
  assert.deepEqual(numeric.rows, [['12.5', '1.2345679']]);
  await assert.rejects(
    new SqlSession().query(
      'SELECT SUBSTRING(value) FROM (VALUES (1)) input(value)',
    ),
    { sqlCode: 'INVALID_ARGUMENT', message: /SUBSTRING expects a string/ },
  );
});

test('keeps window calls out of ordinary expression binding', () => {
  const expression = parsedExpression('ROW_NUMBER() OVER ()');
  assert.equal(expression.type, 'call');
  assert.throws(
    () => compileExpression(expression, { columns: [], parameters: [] }),
    /Window functions are available in SELECT and ORDER BY/,
  );
});

test('rejects query statements used as scalar expressions', () => {
  const statement = parseSql('SELECT 1');
  if (statement.type !== 'select') {
    throw new Error('Expected a SELECT statement');
  }
  assert.throws(
    () => compileExpression(statement, { columns: [], parameters: [] }),
    {
      sqlCode: 'UNSUPPORTED_FEATURE',
      message: 'Unsupported SQL expression: select',
    },
  );
});

test('binds rounded floating scales and propagates null scale values', async () => {
  const { rows } = await new SqlSession().query(
    'SELECT FLOOR(CAST(1.239 AS DOUBLE), 2), ' +
      'CEIL(CAST(1.231 AS DOUBLE), 2), ' +
      'ROUND(CAST(1.235 AS DOUBLE), 2), ' +
      'ROUND(1.23, CAST(NULL AS INTEGER)), ' +
      'FLOOR(CAST(NULL AS DOUBLE), 2)',
  );
  assert.deepEqual(rows, [[
    decimal('1.23'), decimal('1.24'), 1.24, null, null,
  ]]);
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

test('resolves qualified and nested column accesses with SQL null behavior', () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer', qualifier: 'items', namespace: 'db' },
    {
      name: 'payload',
      type: 'struct',
      qualifier: 'items',
      namespace: 'db',
      icebergFieldType: {
        type: 'struct',
        fields: [{ id: 3, name: 'value', type: 'long' }],
      },
    },
  ];
  const id: ExprRef = { type: 'ref', name: 'ID' };
  const qualifiedId: ExprRef = {
    type: 'ref', name: 'id', table: { name: 'items', schema: 'db' },
  };
  const firstColumn = requireValue(columns[0], 'Expected a first column');
  assert.equal(matchesQualifier(firstColumn, undefined), true);
  assert.equal(
    matchesQualifier({ ...firstColumn, qualifiedOnly: true }), false,
  );
  assert.equal(
    matchesQualifier(firstColumn, { name: 'ITEMS', schema: 'DB' }), true,
  );
  assert.equal(
    matchesQualifier(firstColumn, { name: 'items', schema: 'other' }), false,
  );
  assert.equal(findColumnIndex(columns, id), 0);
  assert.equal(findColumnIndex(columns, qualifiedId), 0);
  assert.equal(findColumnIndex(columns, { type: 'ref', name: 'missing' }), -1);
  assert.equal(columnIndex(columns, qualifiedId), 0);
  assert.throws(() => columnIndex(columns, {
    type: 'ref', name: 'missing', table: { name: 'items', schema: 'db' },
  }), {
    sqlCode: 'COLUMN_NOT_FOUND',
    message: 'Unknown column: db.items.missing',
  });
  assert.throws(() => findColumnIndex([
    firstColumn, { ...firstColumn, name: 'ID' },
  ], id), { sqlCode: 'AMBIGUOUS_COLUMN' });
  assert.deepEqual(referencePath({
    type: 'ref', name: 'value', table: { name: 'items', schema: 'db' },
  }), ['db', 'items', 'value']);
  assert.deepEqual(referencePath({
    type: 'ref', name: 'value',
    table: { name: 'items', path: ['catalog', 'db'] },
  }), ['catalog', 'db', 'items', 'value']);
  assert.deepEqual(referencePath(id), ['ID']);
  assert.equal(unknownColumn(qualifiedId).sqlCode, 'COLUMN_NOT_FOUND');

  const value: ExprRef = {
    type: 'ref', name: 'value', table: { name: 'payload' },
  };
  const nested = findColumnAccess(columns, value);
  assert.equal(nested?.index, 1);
  assert.deepEqual(nested?.path, ['value']);
  assert.equal(nested?.column.type, 'bigint');
  assert.deepEqual(columnAccess(columns, value), nested);
  assert(nested);
  const catalogQualified: ExprRef = {
    type: 'ref',
    name: 'value',
    table: { name: 'payload', path: ['catalog', 'db', 'items'] },
  };
  const catalogColumn = {
    ...requireValue(columns[1], 'Expected a nested column'),
    namespace: 'catalog.db',
  };
  assert.deepEqual(
    findColumnAccess([catalogColumn], catalogQualified)?.path,
    ['value'],
  );
  const absent: ExprRef = {
    type: 'ref', name: 'child', table: { name: 'missing' },
  };
  assert.equal(findColumnAccess(columns, absent), undefined);
  assert.throws(() => columnAccess(columns, absent), {
    sqlCode: 'COLUMN_NOT_FOUND',
  });
  assert.equal(readColumn(nested)([
    4,
    orderedStruct([['value', 9n]]),
  ]), 9n);
  assert.equal(readColumn(nested)([4, null]), null);
  assert.equal(
    readColumn({ index: 0, path: [], column: firstColumn })([null]), null,
  );
  assert.equal(readFields(orderedStruct([['Value', 7]]), ['value']), 7);
  assert.equal(readFields(orderedStruct([['Value', null]]), ['value']), null);
  assert.equal(readFields(orderedStruct([['value', 7]]), ['missing']), null);
  assert.equal(readFields('not a struct', ['value']), null);
  assert.throws(() => readFields(
    orderedStruct([['Value', 1], ['VALUE', 2]]), ['value'],
  ), { sqlCode: 'AMBIGUOUS_COLUMN' });
  assert.equal(structField(undefined, 'value'), undefined);
  assert.equal(
    structField({ type: 'list', element: 'long' }, 'value'), undefined,
  );
  assert.equal(structField(columns[1]?.icebergFieldType, 'VALUE')?.id, 3);
  assert.throws(() => structField({
    type: 'struct',
    fields: [
      { name: 'value', type: 'int' },
      { name: 'VALUE', type: 'long' },
    ],
  }, 'value'), { sqlCode: 'AMBIGUOUS_COLUMN' });
});

test('infers nested access and DIV types across SQL value families', () => {
  const context: ExpressionContext = {
    columns: [
      {
        name: 'items',
        type: 'list',
        icebergFieldType: {
          type: 'list', element: 'int', 'element-required': false,
        },
      },
      {
        name: 'mapping',
        type: 'map',
        icebergFieldType: {
          type: 'map', key: 'string', value: 'long', 'value-required': false,
        },
      },
      {
        name: 'record',
        type: 'struct',
        icebergFieldType: {
          type: 'struct',
          fields: [{ name: 'amount', type: 'long' }],
        },
      },
      { name: 'id', type: 'integer' },
    ],
    parameters: [null],
  };
  const item = parsedExpression('items[1]');
  const mapValue = parsedExpression("mapping['key']");
  const nested = parsedExpression('record.amount');
  assert.equal(expressionType(item, context), 'integer');
  assert.equal(expressionFieldType(item, context), 'int');
  assert.equal(expressionType(mapValue, context), 'bigint');
  assert.equal(expressionFieldType(mapValue, context), 'long');
  assert.equal(expressionType(nested, context), 'bigint');
  assert.equal(expressionFieldType(nested, context), 'long');
  assert.deepEqual(
    expressionFieldType(parsedExpression('struct(id, record.amount)'), context),
    {
      type: 'struct',
      fields: [
        { name: 'id', type: 'int' },
        { name: 'amount', type: 'long' },
      ],
    },
  );
  assert.throws(() => expressionType({
    type: 'field',
    value: { type: 'ref', name: 'record' },
    name: 'missing',
  }, context), { sqlCode: 'COLUMN_NOT_FOUND' });
  assert.throws(
    () => expressionType(parsedExpression('id[1]'), context),
    /Subscripts require a list or map/,
  );
  assert.throws(
    () => expressionType(parsedExpression("items['key']"), context),
    /Array subscripts require an integer index/,
  );
  assert.throws(
    () => expressionType({
      type: 'field',
      value: { type: 'ref', name: 'id' },
      name: 'amount',
    }, context),
    /Field access requires a struct/,
  );

  const recordValue = orderedStruct([['amount', 9n]]);
  const explicitField: Expr = {
    type: 'field',
    value: { type: 'ref', name: 'record' },
    name: 'amount',
  };
  assert.equal(
    compileExpression(explicitField, context)([
      null, null, recordValue, null,
    ]),
    9n,
  );
  const nestedColumn: ExprRef = {
    type: 'ref', name: 'amount', table: { name: 'record' },
  };
  const readNestedColumn = compileColumnExpression(nestedColumn, context);
  assert.equal(readNestedColumn({
    vectors: [
      { get: () => null },
      { get: () => null },
      { get: () => recordValue },
      { get: () => null },
    ],
    index: 0,
  }), 9n);

  assert.equal(expressionType(parsedExpression('9 DIV 2'), context), 'bigint');
  assert.equal(expressionType(
    parsedExpression('INTERVAL 1 MONTH DIV INTERVAL 2 YEARS'), context,
  ), 'bigint');
  assert.equal(expressionType(
    parsedExpression('INTERVAL 1 DAY DIV INTERVAL 2 SECONDS'), context,
  ), 'bigint');
  assert.equal(expressionType(
    parsedExpression('INTERVAL 1 DAY DIV $1'), context,
  ), 'bigint');
  assert.throws(
    () => expressionType(
      parsedExpression('INTERVAL 1 MONTH DIV INTERVAL 1 DAY'), context,
    ),
    /DIV expects integral, decimal, or compatible interval arguments/,
  );
  assert.throws(
    () => expressionType(
      parsedExpression('9 DIV CAST(2.5 AS DOUBLE)'), context,
    ),
    /DIV expects integral, decimal, or compatible interval arguments/,
  );
});

test('covers cached decimal inference and compiled nullable subscript paths', () => {
  const columns: ScopeColumn[] = [
    {
      name: 'items',
      type: 'list',
      icebergFieldType: { type: 'list', element: 'int' },
    },
    { name: 'position', type: 'integer' },
    {
      name: 'mapping',
      type: 'map',
      icebergFieldType: { type: 'map', key: 'string', value: 'long' },
    },
  ];
  const context: ExpressionContext = { columns, parameters: [] };
  const text = parsedExpression("'not decimal'");
  assert.equal(decimalExpressionType(text, context), undefined);
  assert.equal(decimalExpressionType(text, context), undefined);

  const item = compileExpression(parsedExpression('items[1]'), context);
  assert.equal(item([{
    kind: 'list', elements: [7, null],
  }, 1, null]), null);
  const badIndex = compileExpression(
    parsedExpression('items[position]'), context,
  );
  assert.throws(() => badIndex([
    { kind: 'list', elements: [7] }, 'bad', null,
  ]), /Array subscripts require an integer index/);

  const mapValue = compileExpression(
    parsedExpression("mapping['key']"), context,
  );
  assert.equal(mapValue([null, 1, {
    kind: 'map', entries: [['key', 9n]],
  }]), 9n);
  assert.equal(mapValue([null, 1, { kind: 'map', entries: [] }]), null);

  const nestedReference: ExprRef = {
    type: 'ref', name: 'amount', table: { name: 'record' },
  };
  const nestedContext: ExpressionContext = {
    columns: [{
      name: 'record',
      type: 'struct',
      icebergFieldType: {
        type: 'struct', fields: [{ name: 'amount', type: 'long' }],
      },
    }],
    parameters: [],
  };
  assert.equal(
    compileColumnExpression(nestedReference, nestedContext)(
      { vectors: [], index: 0 },
    ),
    null,
  );

  assert.throws(
    () => compileExpression(parsedExpression('1e999f'), context),
    {
    sqlCode: 'NUMERIC_OUT_OF_RANGE',
    message: /Float literal is out of range/,
    },
  );
});
