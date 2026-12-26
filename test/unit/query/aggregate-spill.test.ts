import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  memorySource, SqlLimitError, SqlSession, type Column,
} from '../../../src/index.ts';

const columns: Column[] = [
  { name: 'k', type: 'integer' },
  { name: 'v', type: 'integer' },
];

test('disk aggregation preserves grouping, filters, distinct values and sets', async () => {
  const input = [[2, 4], [1, 3], [2, 4], [null, 5], [1, null], [2, 7]];
  const session = (spill: boolean) => new SqlSession({
    limits: spill ? { maxAggregateSpillBytes: 4 * 1024 * 1024 } : {},
  }).register('items', memorySource(columns, input));
  const queries = [
    'SELECT k, COUNT(*), COUNT(DISTINCT v), SUM(v), MIN(v), MAX(v) ' +
      'FROM items WHERE v IS NULL OR v >= 3 GROUP BY k HAVING COUNT(*) > 0 ' +
      'ORDER BY k NULLS FIRST',
    'SELECT k, v, GROUPING_ID(k,v), COUNT(*), COUNT(DISTINCT v) FROM items ' +
      'GROUP BY GROUPING SETS ((k,v),(k),(k),()) ' +
      'ORDER BY GROUPING_ID(k,v), k NULLS FIRST, v NULLS FIRST',
    'SELECT k, COUNT(*) FROM items WHERE FALSE GROUP BY ROLLUP(k) ORDER BY k',
    'SELECT k + 1 AS n, SUM(v) FROM items GROUP BY k + 1 ' +
      'ORDER BY n NULLS FIRST',
    'SELECT x.k, SUM(x.v + (SELECT MAX(y.v) FROM items y WHERE y.k = x.k)), ' +
      'COUNT(*) FILTER (WHERE x.v > (SELECT 3)) FROM items x GROUP BY x.k ' +
      'ORDER BY x.k NULLS FIRST',
  ];
  for (const query of queries) {
    assert.deepEqual((await session(true).query(query)).rows,
      (await session(false).query(query)).rows, query);
  }
});

test('streams more groups than fit in the working-memory budget', async () => {
  const input = Array.from(
    { length: 20_000 }, (_, index) => [index, index % 7],
  );
  const session = (spill: boolean) => new SqlSession({ limits: {
    maxWorkingMemoryBytes: 1024 * 1024,
    ...(spill && { maxAggregateSpillBytes: 32 * 1024 * 1024 }),
  } }).register('items', memorySource(columns, input));
  const query = 'SELECT k, COUNT(*), SUM(v) FROM items GROUP BY k';
  const limited = (await session(false).stream(query)).rows;
  await assert.rejects(Array.fromAsync(limited), SqlLimitError);
  const seen = new Set<number>();
  const streamed = (await session(true).stream(query)).rows;
  for await (const [key, count, sum] of streamed) {
    assert(typeof key === 'number');
    const id = key;
    assert.equal(count, 1n);
    assert.equal(sum, BigInt(id % 7));
    assert.equal(seen.has(id), false);
    seen.add(id);
  }
  assert.equal(seen.size, input.length);
});

test('enforces disk and per-group memory limits', async () => {
  const input = Array.from({ length: 2_000 }, (_, index) => [0, index]);
  const session = (maxAggregateSpillBytes: number) => new SqlSession({ limits: {
    maxWorkingMemoryBytes: 64 * 1024, maxAggregateSpillBytes,
  } }).register('items', memorySource(columns, input));
  const disk = 'SELECT v, COUNT(*) FROM items GROUP BY v';
  await assert.rejects(Array.fromAsync((await session(8192).stream(disk)).rows),
    (error: unknown) => error instanceof SqlLimitError &&
      error.limitName === 'maxAggregateSpillBytes');
  const distinct = 'SELECT k, COUNT(DISTINCT v) FROM items GROUP BY k';
  const rows = (await session(8 * 1024 * 1024).stream(distinct)).rows;
  await assert.rejects(Array.fromAsync(rows),
    (error: unknown) => error instanceof SqlLimitError &&
      error.limitName === 'maxWorkingMemoryBytes');
  assert.throws(() => session(8191));
});

test('removes temporary files when a stream closes or aborts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aggregate-spill-test-'));
  const tempVariable = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
  const previous = process.env[tempVariable];
  process.env[tempVariable] = directory;
  try {
    const sql = new SqlSession({
      limits: { maxAggregateSpillBytes: 8 * 1024 * 1024 },
    })
      .register('items', memorySource(columns, [[1, 1], [2, 2], [3, 3]]));
    const query = 'SELECT k, COUNT(*) FROM items GROUP BY k';
    const stream = (await sql.stream(query)).rows[Symbol.asyncIterator]();
    await stream.next();
    assert.equal((await readdir(directory)).length, 1);
    await stream.return?.();
    assert.deepEqual(await readdir(directory), []);

    const controller = new AbortController();
    const aborted = (await sql.stream(query, { signal: controller.signal }))
      .rows[Symbol.asyncIterator]();
    await aborted.next();
    controller.abort();
    await assert.rejects(aborted.next());
    assert.deepEqual(await readdir(directory), []);
  } finally {
    if (previous === undefined) {
      delete process.env[tempVariable];
    } else {
      process.env[tempVariable] = previous;
    }
    await rm(directory, { recursive: true, force: true });
  }
});
