import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqlSession } from '../../../src/index.ts';

test('element_at uses one-based and negative array positions and map keys', async () => {
  const sql = new SqlSession();
  const result = await sql.query(`SELECT
    element_at(array(10, 20, 30), 1),
    element_at(array(10, 20, 30), -1),
    try_element_at(array(10, 20, 30), -3),
    element_at(array(10, 20), 3),
    try_element_at(array(10, 20), -3),
    element_at(map('a', 1, 'b', 2), 'b') + 3,
    try_element_at(map('a', 1), 'missing'),
    element_at(NULL, 1)`);
  assert.deepEqual(result.rows, [[10, 30, 10, null, null, 5, null, null]]);
  assert.deepEqual(result.columns.slice(0, 3).map((column) => column.type), [
    'integer', 'integer', 'integer',
  ]);
  for (const name of ['element_at', 'try_element_at']) {
    await assert.rejects(sql.query(`SELECT ${name}(array(1), 0)`), {
      sqlCode: 'INVALID_ARRAY_INDEX',
    });
    await assert.rejects(sql.query(`SELECT ${name}(array(1), '1')`), {
      sqlCode: 'INVALID_ARGUMENT',
    });
    await assert.rejects(sql.query(`SELECT ${name}(1, 1)`), {
      sqlCode: 'INVALID_ARGUMENT',
    });
  }
});

test('schema_of_variant describes nested values and merges array element schemas', async () => {
  const sql = new SqlSession();
  const result = await sql.query(`SELECT
    schema_of_variant(parse_json('null')),
    schema_of_variant(parse_json('[{"b":true,"a":0}]')),
    schema_of_variant(parse_json('[{"a":1},{"b":true}]')),
    schema_of_variant(parse_json('[1,"x"]')),
    schema_of_variant(parse_json('[1,2.5]')),
    schema_of_variant(parse_json('{"a b": [null, 2]}')),
    schema_of_variant(NULL)`);
  assert.deepEqual(result.rows, [[
    'VOID', 'ARRAY<OBJECT<a: BIGINT, b: BOOLEAN>>',
    'ARRAY<OBJECT<a: BIGINT, b: BOOLEAN>>', 'ARRAY<VARIANT>',
    'ARRAY<DECIMAL(20,1)>', 'OBJECT<`a b`: ARRAY<BIGINT>>', null,
  ]]);
  await assert.rejects(sql.query("SELECT schema_of_variant('text')"), {
    sqlCode: 'INVALID_ARGUMENT',
  });
});
