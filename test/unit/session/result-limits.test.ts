import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SqlSession, type SqlLimitSnapshot, validateSqlLimits,
} from '../../../src/index.ts';

const two = 'SELECT 1 AS n UNION ALL SELECT 2 AS n';
const over = {
  sqlCode: 'LIMIT_EXCEEDED', limitName: 'maxResultRows', limit: 1, actual: 2,
};

test('a session ceiling applies to all output paths in both modes', async () => {
  const modes: ('full' | 'restricted')[] = ['full', 'restricted'];
  for (const access of modes) {
    const db = new SqlSession({ access, limits: { maxResultRows: 1 } });
    const options = { maxResultRows: 10 };
    await assert.rejects(db.query(two, options), over);
    await assert.rejects(db.explainAnalyze(two, options), over);
    await assert.rejects(db.query('EXPLAIN ANALYZE ' + two), over);
    const { rows } = await db.stream(two, options);
    assert.deepEqual((await rows[Symbol.asyncIterator]().next()).value, [1]);
    await assert.rejects(Array.fromAsync(rows), over);
    const { batches } = await db.streamBatches(two, {
      ...options, batchSize: 1,
    });
    assert.equal((await batches.next()).done, false);
    await assert.rejects(batches.next(), over);
    assert.deepEqual((await db.query('SELECT 3')).rows, [[3]]);
  }
});

test('collection and output ceilings are independent and inclusive', async () => {
  const limits = { maxResultRows: 2, maxCollectedRows: 1 };
  const db = new SqlSession({ limits });
  assert.equal((await db.query('SELECT 1')).rows.length, 1);
  await assert.rejects(db.query(two), {
    ...over, limitName: 'maxCollectedRows', operator: 'Result',
  });
  await assert.rejects(db.query(two, { maxResultRows: 1 }), over);
  assert.equal((await db.explainAnalyze(two)).outputRows, 2n);
  assert.equal((await Array.fromAsync((await db.stream(two)).rows)).length, 2);
  const { batches } = await db.streamBatches(two);
  const all = await Array.fromAsync(batches);
  assert.equal(all.reduce((sum, batch) => sum + batch.rowCount, 0), 2);
  const empty = new SqlSession({ limits: { maxCollectedRows: 0 } });
  assert.deepEqual((await empty.query('SELECT 1 WHERE FALSE')).rows, []);
  await assert.rejects(empty.query('SELECT 1'), {
    limitName: 'maxCollectedRows', limit: 0, actual: 1,
  });
  assert.equal((await empty.explainAnalyze(two)).outputRows, 2n);
});

test('the frozen snapshot distinguishes defaults from settings', () => {
  const limits = { maxResultRows: 2, maxCollectedRows: 10 };
  const db = new SqlSession({ limits });
  const snapshot: SqlLimitSnapshot = db.limits;
  limits.maxResultRows = 10;
  assert.equal(snapshot, db.limits);
  assert(Object.isFrozen(snapshot));
  assert(Object.isFrozen(snapshot.configured));
  assert(Object.isFrozen(snapshot.effective));
  assert.equal(snapshot.configured.maxCollectedRows, 10);
  assert.equal(snapshot.effective.maxCollectedRows, 2);
  assert.equal(snapshot.effective.maxResultRows, 2);
  assert.equal(snapshot.effective.maxWorkingMemoryBytes, 256 * 1024 * 1024);
  const strings: number = snapshot.effective.maxStringLength;
  const recursion: number = snapshot.effective.maxRecursionRows;
  assert.equal(strings, 1_000_000);
  assert.equal(recursion, 1_000_000);
  const copy = new SqlSession({ limits: snapshot.configured });
  assert.deepEqual(copy.limits, snapshot);
  const restricted = new SqlSession({ access: 'restricted' });
  assert.equal(restricted.limits.effective.maxCollectedRows, 10_000);
  assert.equal(restricted.limits.effective.maxWorkingMemoryBytes, 64 << 20);
  assert.deepEqual(restricted.limits.configured, {});
  const free = new SqlSession({ limits: { maxWorkingMemoryBytes: null } });
  assert.equal(free.limits.effective.maxWorkingMemoryBytes, null);
  assert.equal(free.limits.effective.maxResultRows, undefined);
  // @ts-expect-error The public ceiling can be unset.
  const ceiling: number = free.limits.effective.maxResultRows;
  assert.equal(ceiling, undefined);
});

test('validate settings once and capture each request before planning', async () => {
  for (const maxCollectedRows of [-1, 0.1, Infinity, NaN, 2 ** 53, null]) {
    assert.throws(() => validateSqlLimits({ maxCollectedRows }), {
      sqlCode: 'INVALID_ARGUMENT', message: /maxCollectedRows/,
    });
  }
  let reads = 0;
  class Settings {
    get maxResultRows() { reads++; return 2; }
    get maxWorkingMemoryBytes() { return null; }
  }
  const db = new SqlSession({ limits: new Settings() });
  assert.equal(reads, 1);
  assert.deepEqual(db.limits.configured, {
    maxResultRows: 2, maxWorkingMemoryBytes: null,
  });
  assert.equal(db.limits.effective.maxResultRows, 2);
  let requests = 0;
  const result = await db.query(two, {
    get maxResultRows() { return ++requests === 1 ? 2 : 1; },
  });
  assert.equal(requests, 1);
  assert.deepEqual(result.rows, [[1], [2]]);
});
