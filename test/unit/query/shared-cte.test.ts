import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Column } from '../../../src/index.ts';
import { memorySource, SqlSession } from '../../../src/index.ts';

function session(maxWorkingMemoryBytes = 16_384) {
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes } });
  const columns: Column[] = [{ name: 'n', type: 'integer' }];
  db.register('nums', memorySource(
    columns, Array.from({ length: 5_000 }, (_, i) => [i]),
  ));
  db.register('dups', memorySource(
    columns, Array.from({ length: 5_000 }, (_, i) => [i % 3]),
  ));
  return db;
}

test('every alias contributes its group keys before the CTE is retained',
  async () => {
    const db = session();
    const result = await db.query(`
      WITH totals AS (
        SELECT n AS k, count(*) AS c FROM nums GROUP BY n
        UNION ALL
        SELECT n AS other, count(*) AS c FROM nums WHERE n > 3 GROUP BY n
      )
      SELECT a.k, b.k, a.c, b.c FROM totals a, totals b
      WHERE a.k = 3 AND 3 + 1 = b.k
    `);
    assert.deepEqual(result.rows, [[3, 4, 1n, 1n], [3, 4, 1n, 1n]]);
  });

test('a direct projection preserves filters on the underlying grouping key',
  async () => {
    const db = session();
    const result = await db.query(`
      WITH totals AS (
        SELECT k AS id, c FROM (
          SELECT n AS k, count(*) AS c FROM nums GROUP BY n
        ) grouped WHERE c > 0
      )
      SELECT a.id, b.id FROM totals a, totals b
      WHERE a.id = 7 AND b.id = 7
    `);
    assert.deepEqual(result.rows, [[7, 7]]);
  });

test('an unrestricted consumer, a limit or a window needs the original groups',
  async () => {
    const db = session(1_000_000);
    const groups = 'SELECT n FROM dups GROUP BY n';
    const unrestricted = await db.query(`
      WITH v AS (${groups}) SELECT b.n FROM v a, v b WHERE a.n = 1 ORDER BY b.n
    `);
    assert.deepEqual(unrestricted.rows, [[0], [1], [2]]);
    const limited = await db.query(`
      WITH v AS (${groups} ORDER BY n LIMIT 1)
      SELECT a.n FROM v a, v b WHERE a.n = 1 AND b.n = 2
    `);
    assert.deepEqual(limited.rows, []);
    const ranked = await db.query(`
      WITH v AS (
        SELECT n, row_number() OVER (ORDER BY n) AS r FROM dups GROUP BY n
      )
      SELECT a.r, b.r FROM v a, v b WHERE a.n = 1 AND b.n = 2
    `);
    assert.deepEqual(ranked.rows, [[2, 3]]);
  });

test('membership retains a null key and fits repeated values in a small budget',
  async () => {
    const db = session();
    const result = await db.query(`
      WITH v AS (SELECT n FROM dups UNION ALL SELECT NULL)
      SELECT n FROM nums WHERE n IN (SELECT n FROM v)
        AND n IN (SELECT n FROM v WHERE n = n) ORDER BY n
    `);
    assert.deepEqual(result.rows, [[0], [1], [2]]);
    const negative = await db.query(`
      WITH v AS (SELECT n FROM dups UNION ALL SELECT NULL)
      SELECT n FROM nums WHERE n NOT IN (SELECT n FROM v)
        AND n NOT IN (SELECT n FROM v)
    `);
    assert.deepEqual(negative.rows, []);
  });

test('membership keeps every join key and respects duplicate-sensitive uses',
  async () => {
    const db = session(1_000_000);
    const joined = await db.query(`
      WITH v AS (SELECT * FROM (VALUES (1,1),(1,2),(2,3)) t(k,j))
      SELECT n FROM nums WHERE n IN (SELECT k FROM v)
        AND n IN (SELECT k FROM v, (VALUES (2)) u(x) WHERE v.j = u.x)
    `);
    assert.deepEqual(joined.rows, [[1]]);
    const mixed = await db.query(`
      WITH v AS (SELECT n FROM dups)
      SELECT count(*) FROM v WHERE n IN (SELECT n FROM v)
    `);
    assert.deepEqual(mixed.rows, [[5000n]]);
  });
