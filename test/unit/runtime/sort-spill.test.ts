import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Column } from '../../../src/index.ts';
import { SqlLimitError, SqlSession, memorySource } from '../../../src/index.ts';

const columns: Column[] = [
  { name: 'id', type: 'integer' },
  { name: 'bucket', type: 'integer' },
];
const rows = Array.from({ length: 2500 }, (_, id): [number, number | null] =>
  [id, id % 13 === 0 ? null : id % 11]);
const query = 'SELECT id, bucket FROM items ' +
  'ORDER BY bucket DESC NULLS FIRST, id ASC';

test('merges multiple disk-backed sort runs with stable SQL ordering', async () => {
  const sql = new SqlSession({ limits: {
    maxWorkingMemoryBytes: 16 * 1024,
    maxSortSpillBytes: 8 * 1024 * 1024,
  } }).register('items', memorySource(columns, rows));
  const { rows: result } = await sql.stream(query);
  const actual = await Array.fromAsync(result);
  const expected = [...rows].sort((left, right) => {
    const a = left[1];
    const b = right[1];
    if (a === null || b === null) {
      if (a === b) {return left[0] - right[0];}
      return a === null ? -1 : 1;
    }
    return b - a || left[0] - right[0];
  });
  assert.deepEqual(actual, expected);
});

test('reports the sort disk limit and closes an interrupted stream', async () => {
  const limited = new SqlSession({ limits: {
    maxWorkingMemoryBytes: 16 * 1024,
    maxSortSpillBytes: 8192,
  } }).register('items', memorySource(columns, rows));
  const { rows: tooLarge } = await limited.stream(query);
  await assert.rejects(Array.fromAsync(tooLarge), (error) =>
    error instanceof SqlLimitError && error.limitName === 'maxSortSpillBytes');

  const controller = new AbortController();
  const sql = new SqlSession({ limits: {
    maxWorkingMemoryBytes: 16 * 1024,
    maxSortSpillBytes: 8 * 1024 * 1024,
  } }).register('items', memorySource(columns, rows));
  const stream = (await sql.stream(query, { signal: controller.signal })).rows;
  assert.equal((await stream.next()).done, false);
  const reason = new Error('cancel sort');
  controller.abort(reason);
  await assert.rejects(stream.next(), (error) => error === reason);
});
