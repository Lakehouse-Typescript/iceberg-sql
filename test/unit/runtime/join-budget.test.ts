import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memorySource, SqlLimitError, SqlSession } from '../../../src/index.ts';

const columns: Parameters<typeof memorySource>[0] = [
  { name: 'n', type: 'integer' },
];

function session(limit: number) {
  const values = memorySource(columns, [[1], [2], [2]], 1);
  return new SqlSession({
    access: 'restricted',
    limits: { maxJoinComparisons: limit },
  }).register('numbers', values);
}

function exceedsJoinBudget(error: unknown) {
  return error instanceof SqlLimitError &&
    error.limitName === 'maxJoinComparisons' &&
    error.actual === error.limit + 1;
}

test('limits cross joins and joins whose candidate rows do not match', async () => {
  const db = session(4);
  await assert.rejects(
    db.query('SELECT a.n FROM numbers a CROSS JOIN numbers b'),
    exceedsJoinBudget,
  );
  await assert.rejects(
    db.query('SELECT a.n FROM numbers a JOIN numbers b ON a.n > b.n + 10'),
    exceedsJoinBudget,
  );
  const limited = await db.query(
    'SELECT a.n FROM numbers a CROSS JOIN numbers b LIMIT 1',
  );
  assert.equal(limited.rows.length, 1);
});

test('shares the comparison budget across hash joins and execution profiles', async () => {
  const db = session(5);
  const sql = 'SELECT a.n FROM numbers a JOIN numbers b ON a.n = b.n ' +
    'JOIN numbers c ON b.n = c.n';
  await assert.rejects(db.query(sql), exceedsJoinBudget);
  await assert.rejects(db.explainAnalyze(sql), exceedsJoinBudget);
  const result = await session(10).query(
    'SELECT a.n FROM numbers a JOIN numbers b ON a.n = b.n',
  );
  assert.equal(result.rows.length, 5);
});

test('limits expanded elements even when a predicate rejects every row', async () => {
  const sql = "SELECT n FROM UNNEST(SPLIT('a,b,c,d,e', ',')) AS u(n) " +
    "WHERE n = 'missing'";
  await assert.rejects(session(4).query(sql), exceedsJoinBudget);
  assert.equal((await session(5).query(sql)).rows.length, 0);
});
