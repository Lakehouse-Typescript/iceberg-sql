import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  binary,
  file,
  memorySource,
  SqlLimitError,
  SqlSession,
} from '../../../src/index.ts';
import type {
  AppendRequest,
  Column,
  ScanRequest,
  SqlValue,
} from '../../../src/index.ts';
import type { MutationRequest } from '../../../src/session/mutation.ts';
import { valueBytes } from '../../../src/runtime/working-memory.ts';

const columns: readonly Column[] = [{ name: 'n', type: 'integer' }];
const numbers = memorySource(columns, [[4], [1], [3], [2]], 1);
const maxWorkingMemoryBytes = 200;
const order = 'SELECT n FROM numbers ORDER BY n';
const join = 'SELECT a.n FROM numbers a JOIN numbers b ON a.n = b.n';

function rejectsMemory(result: Promise<unknown>, operator: string) {
  return assert.rejects(result, (error) => {
    assert(error instanceof SqlLimitError);
    assert.equal(error.sqlCode, 'LIMIT_EXCEEDED');
    assert.equal(error.limitName, 'maxWorkingMemoryBytes');
    assert.equal(error.operator, operator);
    assert(error.actual > error.limit);
    return true;
  });
}

test('counts inline content and remote metadata in FILE values', () => {
  const inline = file({
    uri: null,
    offset: null,
    size: null,
    content_type: null,
    checksum: null,
    inline: binary(Uint8Array.of(1, 2, 3)),
  });
  const remote = file({
    uri: 's3://warehouse/data.parquet',
    offset: 4n,
    size: 12n,
    content_type: 'application/octet-stream',
    checksum: 'sha256:abc',
    inline: null,
  });

  assert(valueBytes(inline) > 0);
  assert(valueBytes(remote) > valueBytes(inline));
});

test('working memory limits sorts, joins, and windows in streaming reads', async () => {
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes } });
  db.register('numbers', numbers);
  await rejectsMemory(db.query(order), 'Sort');
  const rows = await db.stream(`${join} LIMIT 1`);
  await rejectsMemory(Array.fromAsync(rows.rows), 'HashJoin');
  await rejectsMemory(
    db.query('SELECT SUM(n) OVER (ORDER BY n) FROM numbers LIMIT 1'),
    'Window',
  );
  await rejectsMemory(db.explainAnalyze(order), 'Sort');
  await rejectsMemory(db.query(`EXPLAIN ANALYZE ${order}`), 'Sort');
});

test('null disables the default working memory budget', async () => {
  const db = new SqlSession({
    limits: { maxWorkingMemoryBytes: null },
  }).register('numbers', numbers);
  const plan = await db.explainAnalyze(order);
  assert.equal(plan.peakWorkingMemoryBytes, undefined);
  assert.deepEqual((await db.query(order)).rows, [[1], [2], [3], [4]]);
});

test('query collection counts value bytes and closes a scan on exhaustion', async () => {
  const table = memorySource([{ name: 'text', type: 'string' }],
    [['x'.repeat(1024)], ['second']], 1);
  let closed = 0;
  const source = {
    ...table,
    async *scan(request: ScanRequest) {
      try {
        yield* table.scan(request);
      } finally {
        closed++;
      }
    },
  };
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes } });
  db.register('events', source);
  const query = 'SELECT text FROM events';
  await rejectsMemory(db.query(query), 'Result');
  assert.equal(closed, 1);
  const streamed = await Array.fromAsync((await db.stream(query)).rows);
  assert.equal(streamed.length, 2);
  assert.equal(closed, 2);
  assert.throws(
    () => new SqlSession({ limits: { maxWorkingMemoryBytes: Infinity } }),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
});

test('overlapping operators share the budget and statements have separate budgets', async () => {
  const measured = new SqlSession({ limits: { maxWorkingMemoryBytes: 8192 } });
  measured.register('numbers', numbers);
  const sortPlan = await measured.explainAnalyze(order);
  const sortPeak = sortPlan.peakWorkingMemoryBytes;
  const joinPlan = await measured.explainAnalyze(join);
  const joinPeak = joinPlan.peakWorkingMemoryBytes;
  assert(sortPeak && joinPeak);
  const db = new SqlSession({
    limits: { maxWorkingMemoryBytes: Math.max(sortPeak, joinPeak) },
  }).register('numbers', numbers);
  const signal = new AbortController().signal;
  const concurrent = await Promise.all([
    db.explainAnalyze(order, { signal }), db.explainAnalyze(order, { signal }),
  ]);
  assert(concurrent.every((plan) => plan.peakWorkingMemoryBytes === sortPeak));
  await rejectsMemory(db.explainAnalyze(`${join} ORDER BY a.n`), 'Sort');

  const profile = await measured.query(`EXPLAIN ANALYZE ${order}`);
  const index = profile.columns.findIndex(({ name }) =>
    name === 'peak_working_memory_bytes');
  assert(index >= 0);
  assert.equal(profile.rows[0]?.[index], BigInt(sortPeak));
});

test('budgeted top-N falls back from collected worker results', async () => {
  let workers = 0;
  const table = {
    ...numbers,
    exposesDecimalCoefficients: true,
    async runColumnPartitions() {
      workers++;
      return undefined;
    },
  };
  const sql = `${order} LIMIT 1`;
  const defaultSession = new SqlSession().register('numbers', table);
  assert.deepEqual((await defaultSession.query(sql)).rows, [[1]]);
  assert.equal(workers, 0);

  const unbounded = new SqlSession({
    limits: { maxWorkingMemoryBytes: null },
  }).register('numbers', table);
  assert.deepEqual((await unbounded.query(sql)).rows, [[1]]);
  assert.equal(workers, 1);

  const db = new SqlSession({ limits: { maxWorkingMemoryBytes } });
  db.register('numbers', table);
  assert.deepEqual((await db.query(sql)).rows, [[1]]);
  assert.equal(workers, 1);
});

test('top-N releases the reservation for a displaced row', async () => {
  const table = memorySource([
    { name: 'n', type: 'integer' }, { name: 'text', type: 'string' },
  ], [[3, 'x'.repeat(32)], [2, 'second'], [1, 'first']], 1);
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes: 256 } });
  db.register('events', table);
  const query = 'SELECT text FROM events ORDER BY n LIMIT 1';
  const stream = await db.stream(query);
  assert.deepEqual(await Array.fromAsync(stream.rows), [['first']]);
});

test('sorted output transfers its memory reservation to the collector', async () => {
  const measured = new SqlSession({ limits: { maxWorkingMemoryBytes: 8192 } })
    .register('numbers', numbers);
  const peak = (await measured.explainAnalyze(order)).peakWorkingMemoryBytes;
  assert(peak);
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes: peak } })
    .register('numbers', numbers);
  assert.deepEqual((await db.query(order)).rows, [[1], [2], [3], [4]]);
});

test('window output transfers its memory reservation to the collector', async () => {
  const text = 'x'.repeat(1024);
  const events = memorySource([{ name: 'text', type: 'string' }],
    [[text], [text], [text], [text]]);
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes: 18_000 } })
    .register('events', events);
  const sql =
    'SELECT text, text AS copy, ROW_NUMBER() OVER (ORDER BY 1) FROM events';
  assert.deepEqual((await db.query(sql)).rows, [
    [text, text, 1], [text, text, 2], [text, text, 3], [text, text, 4],
  ]);
});

test('retained CTE rows and DISTINCT keys count against the budget', async () => {
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes } });
  db.register('numbers', numbers);
  const cte = 'WITH events AS (SELECT n FROM numbers) ' +
    'SELECT a.n FROM events a JOIN events b ON a.n = b.n';
  const stream = await db.stream('SELECT DISTINCT n FROM numbers');
  await rejectsMemory(Array.fromAsync(stream.rows), 'Distinct');
  await rejectsMemory(db.query(cte), 'CommonTable');
});

test('grouped aggregates and grouping sets share the statement budget', async () => {
  const limited = new SqlSession({ limits: { maxWorkingMemoryBytes: 200 } })
    .register('numbers', numbers);
  const measured = new SqlSession({ limits: { maxWorkingMemoryBytes: 8192 } })
    .register('numbers', numbers);
  for (const keys of ['n', 'n, n % 2', 'ROLLUP(n)']) {
    const sql = `SELECT n, COUNT(*) FROM numbers GROUP BY ${keys}`;
    await rejectsMemory(
      Array.fromAsync((await limited.stream(sql)).rows), 'Aggregate',
    );
    const peak = (await measured.explainAnalyze(sql)).peakWorkingMemoryBytes;
    assert(peak && peak > 200);
    const exact = new SqlSession({ limits: { maxWorkingMemoryBytes: peak } })
      .register('numbers', numbers);
    const reference = new SqlSession().register('numbers', numbers);
    assert.deepEqual(
      await Array.fromAsync((await exact.stream(sql)).rows),
      (await reference.query(sql)).rows,
    );
  }
});

test('aggregate budgets charge retained entries and release replaced values', async () => {
  const text = 'x'.repeat(128);
  const table = memorySource([
    { name: 'n', type: 'integer' }, { name: 'text', type: 'string' },
  ], Array.from({ length: 100 }, (_, index) => [index, text]), 10);
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes: 1024 } })
    .register('events', table);
  for (const expression of [
    'COUNT(DISTINCT n)', 'COUNT(DISTINCT n, text)',
    'SUM(DISTINCT n)', 'COLLECT_LIST(text)',
    'COLLECT_SET(CONCAT(text, CAST(n AS STRING)))',
  ]) {
    await rejectsMemory(db.explainAnalyze(
      `SELECT ${expression} FROM events`,
    ), 'Aggregate');
  }
  const bounded: readonly [string, SqlValue][] = [
    ['COUNT(DISTINCT text)', 1n],
    ['MIN(text)', text],
    ['LAST(text)', text],
    ['COLLECT_SET(text)', { kind: 'list', elements: [text] }],
  ];
  for (const [expression, expected] of bounded) {
    const { rows } = await db.stream(`SELECT ${expression} FROM events`);
    assert.deepEqual(await Array.fromAsync(rows), [[expected]]);
  }
});

test('hash set operations charge keys while UNION ALL streams at zero bytes', async () => {
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes: 0 } });
  const operations: readonly [string, string][] = [
    ['UNION', 'Union'], ['INTERSECT', 'Intersect'],
    ['INTERSECT ALL', 'Intersect'], ['EXCEPT', 'Except'],
    ['EXCEPT ALL', 'Except'],
  ];
  for (const [operation, operator] of operations) {
    const sql = `SELECT 1 ${operation} SELECT 2`;
    await rejectsMemory(Array.fromAsync((await db.stream(sql)).rows), operator);
  }
  const stream = await db.stream('SELECT 1 UNION ALL SELECT 2');
  assert.deepEqual(await Array.fromAsync(stream.rows), [[1], [2]]);
});

test('intersection releases matched keys as it emits rows', async () => {
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes: 256 } });
  const values = 'VALUES (4),(1),(3),(2)';
  for (const operation of ['INTERSECT', 'INTERSECT ALL']) {
    const { rows } = await db.query(`${values} ${operation} ${values}`);
    assert.deepEqual(rows, [[4], [1], [3], [2]]);
  }
});

test('recursive CTEs charge two live rounds and release completed rounds', async () => {
  const sql = 'WITH RECURSIVE t(n) AS (' +
    'SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 50) SELECT n FROM t';
  const session = (bytes: number) =>
    new SqlSession({ limits: { maxWorkingMemoryBytes: bytes } });
  const peak = (await session(8192).explainAnalyze(sql)).peakWorkingMemoryBytes;
  assert(peak && peak > 0);
  const { rows } = await session(peak).stream(sql);
  assert.equal((await Array.fromAsync(rows)).length, 50);
  const limited = await session(peak - 1).stream(sql);
  const iterator = limited.rows[Symbol.asyncIterator]();
  assert.deepEqual(await iterator.next(), { value: [1], done: false });
  await rejectsMemory(Promise.resolve(iterator.next()), 'RecursiveUnion');
});

test('an over-budget INSERT source stops before publication', async () => {
  let published = 0;
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes } })
    .register('numbers', numbers)
    .register('output', {
      ...memorySource(columns, []),
      async append({ rows }: AppendRequest) {
        const result = await Array.fromAsync(rows);
        published += result.length;
        return { rowsWritten: BigInt(result.length) };
      },
    });
  await rejectsMemory(db.execute(`INSERT INTO output ${order}`), 'Sort');
  await rejectsMemory(db.execute(
    'INSERT INTO output SELECT n FROM numbers GROUP BY n',
  ), 'Aggregate');
  assert.equal(published, 0);
  await db.execute(`INSERT INTO output ${order} LIMIT 1`);
  assert.equal(published, 1);
});

test('CTAS and MERGE sources run in the statement budget', async () => {
  let published = 0;
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes } })
    .register('numbers', numbers)
    .register('output', {
      ...memorySource(columns, []),
      async mutate(request: MutationRequest) {
        assert.equal(request.type, 'merge');
        await Array.fromAsync(request.rows);
        published++;
        return {};
      },
    })
    .attachCatalog('lake', {
      listNamespaces: () => [],
      listTables: () => [],
      async loadTable() {
        throw new Error('Unexpected catalog load');
      },
      async createTableAs(_id, _definition, rows) {
        await Array.fromAsync(rows);
        published++;
        return {};
      },
    });
  await rejectsMemory(
    db.execute(`CREATE TABLE lake.output USING ICEBERG AS ${order}`),
    'Sort',
  );
  await rejectsMemory(db.execute(
    `MERGE INTO output t USING (${order}) s ON t.n = s.n ` +
      'WHEN NOT MATCHED THEN INSERT *',
  ), 'Sort');
  assert.equal(published, 0);
});

test('independent and correlated subqueries charge retained state', async () => {
  const db = new SqlSession({
    limits: { maxWorkingMemoryBytes: 64 },
  }).register('numbers', numbers);
  const sql = 'SELECT 1 WHERE 1 IN (SELECT n FROM numbers)';
  await rejectsMemory(db.query(sql), 'Subquery membership');
  await rejectsMemory(db.explainAnalyze(sql), 'Subquery membership');
  await rejectsMemory(db.query(
    'SELECT a.n FROM numbers a WHERE EXISTS ' +
    '(SELECT 1 FROM numbers b WHERE a.n = b.n)',
  ), 'Correlated EXISTS');
});

test('recursive rounds release subquery membership state', async () => {
  const db = new SqlSession({
    limits: { maxWorkingMemoryBytes: 2000 },
  }).register('allowed', memorySource(
    columns, Array.from({ length: 12 }, (_, index) => [index + 1]),
  ));
  const result = await db.explainAnalyze(
    'WITH RECURSIVE walk(n) AS (SELECT 1 UNION ALL ' +
    'SELECT n + 1 FROM walk WHERE n < 12 AND n IN (SELECT n FROM allowed)) ' +
    'SELECT n FROM walk',
  );
  assert.equal(result.outputRows, 12n);
  assert(result.peakWorkingMemoryBytes);
});
