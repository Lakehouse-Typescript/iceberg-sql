import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memorySource, SqlSession } from '../../../src/index.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import {
  specification,
} from '../../../src/query/aggregate/aggregate-specification.ts';
import { binary } from '../../../src/values/values.ts';

const columns: Parameters<typeof memorySource>[0] = [
  { name: 'category', type: 'string' },
  { name: 'value', type: 'string' },
  { name: 'rank', type: 'integer' },
  { name: 'id', type: 'integer' },
  { name: 'keep', type: 'boolean' },
];

function session(): SqlSession {
  return new SqlSession().register('items', memorySource(columns, [
    ['a', 'b', 2, 3, true],
    ['a', 'a', 2, 1, true],
    ['a', null, 9, 0, true],
    ['a', 'c', null, 4, true],
    ['a', 'd', 1, 2, false],
    ['a', 'b', 3, 5, true],
    ['b', null, 1, 6, true],
  ], 2));
}

test('orders, filters and deduplicates string aggregates per group', async () => {
  const sql = session();
  const result = await sql.query(
    "SELECT category, listagg(value, '|') " +
      'WITHIN GROUP (ORDER BY rank DESC NULLS FIRST, id ASC) ' +
      'FILTER (WHERE keep), ' +
      "string_agg(DISTINCT value, ',') " +
      'WITHIN GROUP (ORDER BY value DESC) FILTER (WHERE keep) ' +
      'FROM items GROUP BY category ORDER BY category',
  );
  assert.deepEqual(result.rows, [
    ['a', 'c|b|a|b', 'c,b,a'],
    ['b', null, null],
  ]);
  assert.deepEqual((await sql.query(
    "SELECT listagg(value) WITHIN GROUP (ORDER BY id), " +
      "string_agg(value, NULL) WITHIN GROUP (ORDER BY id) FROM items",
  )).rows, [['adbcb', 'adbcb']]);
  assert.deepEqual((await sql.query(
    "SELECT listagg(value, ',') FROM items WHERE false",
  )).rows, [[null]]);
  assert.deepEqual((await sql.query(
    "SELECT listagg(value, '|') WITHIN GROUP (ORDER BY rank, id) " +
      "FROM items WHERE category = 'a'",
  )).rows, [['c|d|a|b|b']]);
  assert.deepEqual((await sql.query(
    "SELECT listagg('') FROM items WHERE id = 1",
  )).rows, [['']]);
});

test('retains order keys when the source projection and aliases are pruned', async () => {
  const sql = session();
  const result = await sql.query(
    'SELECT category, listagg(value, $1) ' +
      'WITHIN GROUP (ORDER BY rank ASC NULLS LAST, id DESC) ' +
      'FILTER (WHERE keep) AS joined ' +
      'FROM (SELECT * FROM items) source GROUP BY category ORDER BY category',
    { parameters: [' / '] },
  );
  assert.deepEqual(result.rows, [['a', 'b / a / b / c'], ['b', null]]);
});

test('merges ordered states without changing their inputs', () => {
  const statement = parseSql(
    "SELECT listagg(DISTINCT value, ',') " +
      'WITHIN GROUP (ORDER BY value DESC NULLS LAST)',
  );
  assert.equal(statement.type, 'select');
  if (statement.type !== 'select') {
    throw new Error('Expected a select');
  }
  const call = statement.columns[0]?.expr;
  if (call?.type !== 'call') {
    throw new Error('Expected an aggregate');
  }
  const spec = specification(call, { columns, parameters: [] });
  const left = spec.create();
  const right = spec.create();
  spec.add(left, ['a', 'b', 1, 1, true]);
  spec.add(left, ['a', 'a', 2, 2, true]);
  spec.add(right, ['a', 'b', 3, 3, true]);
  spec.add(right, ['a', 'c', 4, 4, true]);
  assert.equal(spec.finish(spec.merge(left, right)), 'c,b,a');
  assert.equal(spec.finish(left), 'b,a');
  assert.equal(spec.finish(right), 'c,b');
  assert.equal(spec.finish(spec.merge(right, left)), 'c,b,a');
});

test('aggregates binary values without decoding them', async () => {
  const bytes = (...values: number[]) => binary(new Uint8Array(values));
  const sql = new SqlSession().register('bytes', memorySource([
    { name: 'v', type: 'binary' },
    { name: 'n', type: 'integer' },
  ], [[bytes(255), 2], [null, 0], [bytes(0, 128), 1]]));
  assert.deepEqual((await sql.query(
    'SELECT listagg(v, $1) WITHIN GROUP (ORDER BY n) FROM bytes',
    { parameters: [bytes(42)] },
  )).rows, [[bytes(0, 128, 42, 255)]]);
});

test('orders values within moving window frames', async () => {
  const sql = session();
  const result = await sql.query(
    "SELECT id, listagg(value, ',') " +
      'WITHIN GROUP (ORDER BY rank DESC NULLS FIRST, id ASC) ' +
      'OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) ' +
      "FROM items WHERE category = 'a' ORDER BY id",
  );
  assert.deepEqual(result.rows, [
    [0, null],
    [1, 'a'],
    [2, 'a,d'],
    [3, 'b,d'],
    [4, 'c,b'],
    [5, 'c,b'],
  ]);
});

test('validates ordered string aggregate arguments and limits', async () => {
  const sql = session();
  for (const query of [
    'SELECT listagg() FROM items',
    'SELECT listagg(*) FROM items',
    "SELECT listagg(value, ',', ';') FROM items",
    'SELECT listagg(value, value) FROM items WHERE false',
    'SELECT listagg(value, 4) FROM items',
    "SELECT listagg(DISTINCT value, ',') " +
      'WITHIN GROUP (ORDER BY rank) FROM items',
    'SELECT listagg(DISTINCT value) ' +
      'WITHIN GROUP (ORDER BY value, id) FROM items',
    'SELECT listagg(value) FILTER (WHERE rank) FROM items',
    'SELECT listagg(value) IGNORE NULLS FROM items',
    'SELECT sum(rank) WITHIN GROUP (ORDER BY rank) FROM items',
  ]) {
    await assert.rejects(sql.query(query), {
      sqlCode: /INVALID_ARGUMENT|SYNTAX_ERROR/,
    });
  }
  const limited = new SqlSession({ limits: { maxStringLength: 3 } })
    .register('items', memorySource(columns, [
      ['a', 'ab', 1, 1, true], ['a', 'cd', 2, 2, true],
    ]));
  await assert.rejects(limited.query(
    "SELECT listagg(value, ',') FROM items",
  ), { sqlCode: 'LIMIT_EXCEEDED' });
});
