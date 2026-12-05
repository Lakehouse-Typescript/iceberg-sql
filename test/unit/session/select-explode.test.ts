import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memorySource, SqlSession } from '../../../src/index.ts';
import type { SqlList, SqlMap } from '../../../src/values/values.ts';

const items: SqlList = { kind: 'list', elements: [3, 4] };
const attributes: SqlMap = {
  kind: 'map',
  entries: [['a', 1], ['b', 2]],
};

function inputSession(): SqlSession {
  return new SqlSession().register('inputs', memorySource([
    {
      name: 'items',
      type: 'list',
      icebergFieldType: { type: 'list', element: 'int' },
    },
    {
      name: 'attributes',
      type: 'map',
      icebergFieldType: { type: 'map', key: 'string', value: 'int' },
    },
    { name: '__explode_source_0', type: 'string' },
    { name: '__explode_column_0', type: 'integer' },
  ], [[items, attributes, 'source', 99]]));
}

test('EXPLODE keeps wildcard columns and avoids internal name collisions', async () => {
  const session = inputSession();
  const result = await session.query(
    'SELECT *, EXPLODE(items) AS element FROM inputs',
  );

  assert.deepEqual(result.columns.map(({ name }) => name), [
    'items', 'attributes', '__explode_source_0', '__explode_column_0',
    'element',
  ]);
  assert.deepEqual(result.rows, [
    [items, attributes, 'source', 99, 3],
    [items, attributes, 'source', 99, 4],
  ]);

  const projected = await session.query(
    'SELECT EXPLODE(items) AS element, __explode_column_0 FROM inputs',
  );
  assert.deepEqual(projected.columns.map(({ name }) => name), [
    'element', '__explode_column_0',
  ]);
  assert.deepEqual(projected.rows, [[3, 99], [4, 99]]);
});

test('EXPLODE assigns default list and map column names', async () => {
  const session = inputSession();
  const list = await session.query('SELECT EXPLODE(ARRAY[1, 2])');
  const map = await session.query('SELECT EXPLODE(attributes) FROM inputs');

  assert.deepEqual(list.columns.map(({ name }) => name), ['col']);
  assert.deepEqual(list.rows, [[1], [2]]);
  assert.deepEqual(map.columns.map(({ name }) => name), ['key', 'value']);
  assert.deepEqual(map.rows, [['a', 1], ['b', 2]]);
});

test('EXPLODE accepts aliases for list and map outputs', async () => {
  const session = inputSession();
  const list = await session.query(
    'SELECT EXPLODE(ARRAY[1, 2]) AS (item)',
  );
  const map = await session.query(
    'SELECT EXPLODE(attributes) AS (attribute, amount) FROM inputs',
  );

  assert.deepEqual(list.columns.map(({ name }) => name), ['item']);
  assert.deepEqual(list.rows, [[1], [2]]);
  assert.deepEqual(map.columns.map(({ name }) => name), [
    'attribute', 'amount',
  ]);
  assert.deepEqual(map.rows, [['a', 1], ['b', 2]]);
});

test('EXPLODE rejects invalid generator positions and output aliases', async () => {
  const session = inputSession();
  const invalid = [
    {
      sql: 'SELECT EXPLODE(ARRAY[1]), EXPLODE(ARRAY[2])',
      code: 'UNSUPPORTED_FEATURE',
      message: 'Only one EXPLODE generator is allowed in a SELECT list',
    },
    {
      sql: 'SELECT COALESCE(EXPLODE(ARRAY[1]), 0)',
      code: 'UNSUPPORTED_FEATURE',
      message: 'EXPLODE must be a top-level SELECT expression',
    },
    {
      sql: 'SELECT EXPLODE(ARRAY[1]) AS (one, two)',
      code: 'INVALID_ARGUMENT',
      message: 'EXPLODE returns 1 columns but 2 aliases were supplied',
    },
    {
      sql: 'SELECT EXPLODE(attributes) AS item FROM inputs',
      code: 'INVALID_ARGUMENT',
      message: 'Map EXPLODE requires two aliases: AS (key, value)',
    },
    {
      sql: 'SELECT 1 AS (one, two)',
      code: 'INVALID_ARGUMENT',
      message: 'Multiple column aliases require EXPLODE',
    },
  ];

  for (const { sql, code, message } of invalid) {
    await assert.rejects(session.query(sql), { sqlCode: code, message });
  }
});

test('EXPLODE requires one unfiltered, non-windowed collection argument', async () => {
  const invalid = [
    'SELECT EXPLODE()',
    'SELECT EXPLODE(ARRAY[1], ARRAY[2])',
    'SELECT EXPLODE(DISTINCT ARRAY[1])',
    'SELECT EXPLODE(ARRAY[1]) FILTER (WHERE TRUE)',
    'SELECT EXPLODE(ARRAY[1]) OVER ()',
  ];

  for (const sql of invalid) {
    await assert.rejects(inputSession().query(sql), {
      sqlCode: 'INVALID_ARGUMENT',
      message: 'EXPLODE requires one collection expression',
    });
  }
});
