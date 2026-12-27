import assert from 'node:assert/strict';
import { test } from 'node:test';
import { namedRows, SqlSession } from '../../../src/index.ts';

test('named rows work with collected and streamed SQL results', async () => {
  const session = new SqlSession();
  const sql = 'SELECT 1 AS id, NULL AS label';
  for (const result of [await session.query(sql), await session.stream(sql)]) {
    assert.deepEqual(await Array.fromAsync(namedRows(result)), [
      { id: 1, label: null },
    ]);
  }
});

test('named rows preserve exact values and close a stopped source', async () => {
  let closed = false;
  async function* rows() {
    try {
      yield [9007199254740993n];
      assert.fail('unexpected second read');
    } finally {
      closed = true;
    }
  }
  const columns = [{ name: '__proto__' }];
  for await (const row of namedRows({ columns, rows: rows() })) {
    assert.equal(Object.getPrototypeOf(row), Object.prototype);
    assert.equal(row['__proto__'], 9007199254740993n);
    break;
  }
  assert.equal(closed, true);
});

test('duplicate labels and incomplete rows keep their SQL codes', async () => {
  const id = { name: 'id' };
  await assert.rejects(namedRows({ columns: [id, id], rows: [] }).next(),
    { sqlCode: 'AMBIGUOUS_COLUMN' });
  await assert.rejects(namedRows({ columns: [id], rows: [[]] }).next(),
    { sqlCode: 'INVALID_ARGUMENT' });
});

test('built-in and numeric names keep separate values', async () => {
  const columns = ['constructor', '__proto__', '0'].map(name => ({ name }));
  const rows = [[1, null, 'a'], [2, 3, 'b']];
  const result = await Array.fromAsync(namedRows({ columns, rows }));
  assert.deepEqual(result, [
    { constructor: 1, ['__proto__']: null, 0: 'a' },
    { constructor: 2, ['__proto__']: 3, 0: 'b' },
  ]);
  await assert.rejects(
    namedRows({ columns, rows: [new Array<number>(3)] }).next(),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
});
