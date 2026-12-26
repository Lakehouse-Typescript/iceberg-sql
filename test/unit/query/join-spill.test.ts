import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  decimal, memorySource, SqlLimitError, SqlSession, type Column,
} from '../../../src/index.ts';

const columns: Column[] = [
  { name: 'k', type: 'integer' },
  { name: 'v', type: 'integer' },
];
const left = [[1, 10], [1, 11], [2, 20], [null, 30], [4, 40]];
const right = [[1, 11], [1, 12], [3, 30], [null, 31], [4, 39]];

function session(spill: boolean) {
  return new SqlSession({ limits: spill ? { maxJoinSpillBytes: 8 << 20 } : {} })
    .register('l', memorySource(columns, left))
    .register('r', memorySource(columns, right));
}

function comparable(rows: readonly (readonly unknown[])[]) {
  return rows.map((row) => JSON.stringify(row, (_, value: unknown) =>
    typeof value === 'bigint' ? `bigint:${value}` : value)).sort();
}

test('disk joins preserve matches, nulls, predicates and outer rows', async () => {
  const queries = [
    'SELECT a.k, a.v, b.k, b.v FROM l a JOIN r b ON a.k = b.k',
    'SELECT a.k, a.v, b.v FROM l a LEFT JOIN r b ' +
      'ON a.k = b.k AND a.v < b.v',
    'SELECT a.v, b.v FROM l a RIGHT JOIN r b ON a.k = b.k',
    'SELECT a.v, b.v FROM l a FULL JOIN r b ON a.k = b.k AND a.v < b.v',
    'SELECT a.k, a.v FROM l a LEFT SEMI JOIN r b ON a.k = b.k',
    'SELECT a.k, a.v FROM l a LEFT ANTI JOIN r b ON a.k = b.k',
    'SELECT a.v, b.v FROM l a JOIN r b ON a.k IS NOT DISTINCT FROM b.k',
    'SELECT a.v, b.v FROM l a JOIN r b ON a.k + 1 = b.k + 1',
    'SELECT a.v, b.v FROM l a JOIN r b ON a.k = b.k AND a.v = b.v',
    'SELECT COUNT(*) FROM l a JOIN r b ON a.k = b.k',
    'SELECT a.k, COUNT(b.v) FROM l a LEFT JOIN r b ON a.k = b.k GROUP BY a.k',
  ];
  for (const query of queries) {
    assert.deepEqual(
      comparable((await session(true).query(query)).rows),
      comparable((await session(false).query(query)).rows),
      query,
    );
  }
});

test('disk joins match varied inputs and empty sides', async () => {
  let state = 17;
  function next() {
    state = (state * 48271) % 2147483647;
    return state;
  }
  const queries = [
    'SELECT a.k, a.v, b.k, b.v FROM l a FULL JOIN r b ON a.k = b.k',
    'SELECT a.k, a.v, b.v FROM l a LEFT JOIN r b USING (k)',
    'SELECT a.k, a.v FROM l a LEFT ANTI JOIN r b ' +
      'ON a.k IS NOT DISTINCT FROM b.k AND a.v < b.v',
  ];
  for (let trial = 0; trial < 8; trial++) {
    const values = (count: number) => Array.from({ length: count }, () => {
      const key = next() % 5;
      return [key === 4 ? null : key, next() % 9];
    });
    const a = values(trial * 2);
    const b = values((7 - trial) * 3);
    const sql = (spill: boolean) => new SqlSession({
      limits: spill ? { maxJoinSpillBytes: 8 << 20 } : {},
    })
      .register('l', memorySource(columns, a))
      .register('r', memorySource(columns, b));
    for (const query of queries) {
      assert.deepEqual(
        comparable((await sql(true).query(query)).rows),
        comparable((await sql(false).query(query)).rows),
        query,
      );
    }
  }
});

test('joins exceed memory without spill and finish with a disk budget', async () => {
  const values = Array.from(
    { length: 20_000 }, (_, index) => [index, index % 7],
  );
  const sql = (spill: boolean) => new SqlSession({ limits: {
    maxWorkingMemoryBytes: 512 * 1024,
    ...(spill && { maxJoinSpillBytes: 32 * 1024 * 1024 }),
  } })
    .register('l', memorySource(columns, values))
    .register('r', memorySource(columns, values));
  const query = 'SELECT a.k, b.v FROM l a JOIN r b ON a.k = b.k';
  await assert.rejects(Array.fromAsync((await sql(false).stream(query)).rows),
    (error: unknown) => error instanceof SqlLimitError &&
      error.limitName === 'maxWorkingMemoryBytes');
  const seen = new Set<number>();
  for await (const [key, value] of (await sql(true).stream(query)).rows) {
    assert(typeof key === 'number');
    const id = key;
    assert.equal(value, id % 7);
    assert.equal(seen.has(id), false);
    seen.add(id);
  }
  assert.equal(seen.size, values.length);
  const capped = new SqlSession({ limits: { maxJoinSpillBytes: 8192 } })
    .register('l', memorySource(columns, values))
    .register('r', memorySource(columns, values));
  await assert.rejects(Array.fromAsync((await capped.stream(query)).rows),
    (error: unknown) => error instanceof SqlLimitError &&
      error.limitName === 'maxJoinSpillBytes');
  assert.throws(() => new SqlSession({ limits: { maxJoinSpillBytes: 8191 } }));
});

test('removes join spill files on stream close and abort', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'join-spill-test-'));
  const tempVariable = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
  const previous = process.env[tempVariable];
  process.env[tempVariable] = directory;
  try {
    const values = Array.from({ length: 5000 }, (_, index) => [index, index]);
    const sql = new SqlSession({ limits: { maxJoinSpillBytes: 8 << 20 } })
      .register('l', memorySource(columns, values))
      .register('r', memorySource(columns, values));
    const query = 'SELECT a.v, b.v FROM l a JOIN r b ON a.k = b.k';
    const stream = (await sql.stream(query)).rows[Symbol.asyncIterator]();
    await stream.next();
    assert.equal((await readdir(directory)).length, 1);
    await stream.return?.();
    assert.deepEqual(await readdir(directory), []);
    const controller = new AbortController();
    const aborted = (await sql.stream(query, {
      signal: controller.signal,
    })).rows[Symbol.asyncIterator]();
    await aborted.next();
    controller.abort();
    await assert.rejects(aborted.next());
    assert.deepEqual(await readdir(directory), []);
  } finally {
    if (previous === undefined) {
      delete process.env[tempVariable];
    }
    else {
      process.env[tempVariable] = previous;
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test('probe-only joins spill exact composite counts in two pages', async () => {
  const probe = [[1, 1], [2, 2], [null, 3], [4, 4]];
  const build = [[1, 1], [1, 1], [2, 2], [null, 3]];
  const sql = new SqlSession({ limits: { maxJoinSpillBytes: 8192 } })
    .register('l', memorySource(columns, probe))
    .register('r', memorySource(columns, build));
  const on = ' ON a.k = b.k AND a.v = b.v';
  const query = 'SELECT a.v FROM l a LEFT JOIN r b' + on;
  assert.deepEqual((await sql.query(query + ' ORDER BY a.v')).rows,
    [[1], [1], [2], [3], [4]]);
  const inner = 'SELECT a.v FROM l a JOIN r b' + on;
  assert.deepEqual((await sql.query(inner + ' ORDER BY a.v')).rows,
    [[1], [1], [2]]);
  await assert.rejects(sql.query('SELECT b.v FROM l a LEFT JOIN r b' + on),
    (error: unknown) => error instanceof SqlLimitError &&
      error.limitName === 'maxJoinSpillBytes');
});

test('probe-only projection still evaluates build predicates', async () => {
  const query = 'SELECT a.v FROM l a JOIN r b ON a.k = b.k AND a.v < b.v';
  assert.deepEqual((await session(true).query(query + ' ORDER BY a.v')).rows,
    [[10], [10], [11]]);
});

test('right joins retain probe rows and preserve later references', async () => {
  const query = 'SELECT b.v FROM l a RIGHT JOIN r b ON a.k = b.k';
  assert.deepEqual((await session(true).query(query + ' ORDER BY b.v')).rows,
    [[11], [11], [12], [12], [30], [31], [39]]);
  const filtered = query + ' WHERE a.v IS NULL ORDER BY b.v';
  assert.deepEqual((await session(true).query(filtered)).rows, [[30], [31]]);
  const chained = query + ' JOIN l c ON a.v = c.v ORDER BY b.v';
  assert.deepEqual((await session(true).query(chained)).rows,
    [[11], [11], [12], [12], [39]]);
});

test('counted composite keys preserve strings and exact decimal scales', async () => {
  const fields: Column[] = [
    {name: 'id', type: 'bigint'},
    {name: 'customer_id', type: 'bigint'},
    {name: 'country', type: 'string'},
    {name: 'amount', type: 'decimal'},
  ];
  const a = decimal('9007199254740993.20');
  const b = decimal('9007199254740993.200');
  const c = decimal('9007199254740993.21');
  const sql = new SqlSession({limits: {maxJoinSpillBytes: 8192}})
    .register('l', memorySource(fields, [
      [1n, 2n, 'JP', a], [2n, 2n, 'JP', null],
      [3n, 2n, 'é', a], [4n, 2n, 'x:1', decimal('-1.20')],
      [5n, 2n, 'JP', c], [6n, 2n, 'DE', a],
    ]))
    .register('r', memorySource(fields, [
      [1n, 2n, 'JP', b], [1n, 2n, 'JP', a], [2n, 2n, 'JP', null],
      [3n, 2n, 'e\u0301', a], [4n, 2n, 'x:1', decimal('-1.2')],
      [5n, 2n, 'JP', b],
    ]));
  const result = await sql.query(
    'SELECT l.id FROM l JOIN r ON l.id = r.id AND l.country = r.country ' +
    'AND l.customer_id = r.customer_id AND l.amount = r.amount ORDER BY l.id',
  );
  assert.deepEqual(result.rows, [[1n], [1n], [4n]]);
});
