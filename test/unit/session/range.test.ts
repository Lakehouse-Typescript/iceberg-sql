import assert from 'node:assert/strict';
import test from 'node:test';
import { SqlSession } from '../../../src/index.ts';

test('RANGE streams signed IDs with aliases and limits', async () => {
  const db = new SqlSession();
  const rows = async (sql: string) => (await db.query(sql)).rows;
  assert.deepEqual(await rows('SELECT id FROM range(3)'), [[0n], [1n], [2n]]);
  assert.deepEqual(await rows('SELECT r.x FROM range(5,-2,-3) AS r(x)'),
    [[5n], [2n], [-1n]]);
  assert.deepEqual(await rows('SELECT id FROM range(4,1)'), []);
  assert.deepEqual(await rows('SELECT id FROM range(1000000000) LIMIT 2'),
    [[0n], [1n]]);
  assert.deepEqual(await rows('SELECT count(*) FROM range(8193)'), [[8193n]]);
  assert.deepEqual(await rows(
    'SELECT count(*) FROM range(20) WHERE id < 4',
  ), [[4n]]);
  assert.deepEqual(await rows('SELECT id FROM range(4099) WHERE id >= 4095'),
    [[4095n], [4096n], [4097n], [4098n]]);
  assert.deepEqual(await rows(
    'WITH range AS (SELECT 42 AS id) SELECT id FROM range(1)',
  ), [[0n]]);
});

test('RANGE rejects invalid inputs and respects scan limits', async () => {
  const db = new SqlSession({ limits: { maxScannedRows: 5 } });
  for (const args of ['1,2,0', '1,2,3,4', '1.5', '9223372036854775808']) {
    await assert.rejects(db.query('SELECT * FROM range(' + args + ')'));
  }
  await assert.rejects(db.query('SELECT * FROM range(6)'));
  const restricted = new SqlSession({ access: 'restricted' });
  await assert.rejects(restricted.query('SELECT * FROM range(1)'), {
    sqlCode: 'ACCESS_DENIED',
  });
});
