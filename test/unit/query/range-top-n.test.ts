import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqlSession } from '../../../src/index.ts';

test('orders ranges with either step and applies offsets and filters', async () => {
  const sql = new SqlSession();
  const cases: [string, bigint[]][] = [
    ['SELECT id FROM range(20, -1, -3) ' +
      'ORDER BY id ASC LIMIT 3 OFFSET 1', [5n, 8n, 11n]],
    ['SELECT id FROM range(0, 20, 3) ' +
      'ORDER BY id DESC LIMIT 3 OFFSET 1', [15n, 12n, 9n]],
    ['SELECT id FROM range(10) WHERE id < 6 ' +
      'ORDER BY id DESC LIMIT 3', [5n, 4n, 3n]],
    ['SELECT id FROM range(0) ORDER BY id DESC LIMIT 3', []],
  ];
  for (const [query, expected] of cases) {
    assert.deepEqual(
      (await sql.query(query)).rows.map((row) => row[0]),
      expected,
      query,
    );
  }
});
