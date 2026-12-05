import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  getSqlErrorCode,
  memorySource,
  SqlSession,
} from '../../../src/index.ts';
import type {
  ScanRequest, SqlCatalog, SqlSessionOptions, TableProvider,
} from '../../../src/index.ts';
import { parseSql } from '../../../src/parser/parse.ts';

const denied = { sqlCode: 'ACCESS_DENIED' };
const orders = memorySource([
  { name: 'id', type: 'integer' },
  { name: 'reference', type: 'string' },
], [[1, "O'Reilly; report"], [2, 'web']]);

class ClassTableProvider implements TableProvider {
  readonly #source = orders;

  get columns() {
    return this.#source.columns;
  }

  scan(request: ScanRequest) {
    return this.#source.scan(request);
  }
}

test('restricted reads bind parameters and use a session-local registry', async () => {
  const reader = new SqlSession({
    access: 'restricted',
    limits: { maxResultRows: 1 },
  }).register('orders', orders);
  const other = new SqlSession({ access: 'restricted' });
  const sql = 'SELECT id FROM orders WHERE reference = $1';
  const options = { parameters: ["O'Reilly; report"] };
  assert.deepEqual((await reader.query(sql, options)).rows, [[1]]);
  assert.equal((await reader.explainAnalyze(sql, options)).outputRows, 1n);
  const stream = await reader.stream(sql, options);
  assert.deepEqual(await Array.fromAsync(stream.rows), [[1]]);
  await assert.rejects(other.query(sql, options), denied);
  await assert.rejects(reader.query('SELECT id FROM orders'), {
    sqlCode: 'LIMIT_EXCEEDED', limitName: 'maxResultRows',
  });
  await assert.rejects(reader.query('SELECT 1; SELECT 2'), {
    sqlCode: 'SYNTAX_ERROR',
  });
});

test('restricted reads preserve class-based table provider methods', async () => {
  const reader = new SqlSession({ access: 'restricted' })
    .register('orders', new ClassTableProvider());
  assert.deepEqual(
    (await reader.query('SELECT id FROM orders ORDER BY id')).rows,
    [[1], [2]],
  );
});

test('restricted planning applies registry permissions in nested reads', async () => {
  const reader = new SqlSession({ access: 'restricted' })
    .register('orders', orders);
  const allowed = `WITH authorized AS (SELECT id FROM ORDERS)
    SELECT id FROM authorized ORDER BY id`;
  assert.deepEqual((await reader.query(allowed)).rows, [[1], [2]]);
  await reader.explain(allowed);
  for (const sql of [
    'SELECT * FROM lake.reporting.private_orders',
    'SELECT * FROM (SELECT * FROM private_orders) AS nested',
    'WITH orders AS (SELECT * FROM private_orders) SELECT * FROM orders',
    'SELECT id FROM orders WHERE id IN (SELECT id FROM private_orders)',
    'SELECT id FROM orders UNION ALL SELECT id FROM private_orders',
  ]) {
    await assert.rejects(reader.explain(sql), denied);
    await assert.rejects(reader.query(sql), denied);
  }
});

test('restricted sessions reject write and discovery entry points', async () => {
  let writes = 0;
  const reader = new SqlSession({ access: 'restricted' })
    .register('orders', {
      ...orders,
      async append() {
        writes++;
        return { rowsWritten: 1n };
      },
      async mutate() {
        writes++;
        return {};
      },
      async manage() {
        writes++;
        return {};
      },
    });
  const catalog: SqlCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      throw new Error('Unexpected catalog load');
    },
  };
  assert.throws(() => reader.attachCatalog('lake', catalog), denied);
  for (const sql of [
    "INSERT INTO orders VALUES (3, 'web')",
    'UPDATE orders SET id = 3',
    'DELETE FROM orders WHERE id = 1',
    'CREATE NAMESPACE lake.reports',
    'CREATE TABLE lake.reports.copy USING ICEBERG AS SELECT * FROM orders',
    'ALTER TABLE orders ADD COLUMN source STRING',
    "CALL lake.system.rewrite_manifests(table => 'reports.orders')",
    'MERGE INTO orders t USING (SELECT * FROM orders) s ON t.id = s.id ' +
      'WHEN NOT MATCHED THEN INSERT *',
  ]) {
    parseSql(sql);
    await assert.rejects(reader.execute(sql), denied);
  }
  for (const sql of ['SHOW TABLES', 'DELETE FROM orders WHERE id = 1']) {
    await assert.rejects(reader.query(sql), denied);
    await assert.rejects(reader.stream(sql), denied);
    await assert.rejects(reader.explain(sql), denied);
    await assert.rejects(reader.explainAnalyze(sql), denied);
  }
  assert.equal(writes, 0);
});

test('restricted sessions use registered views without discovering metadata or history', async () => {
  const history = memorySource([{ name: 'snapshot_id', type: 'integer' }],
    [[42]]);
  let called = 0;
  const provider = {
    ...orders,
    metadataTable() {
      called++;
      return history;
    },
    atSnapshot() {
      called++;
      return history;
    },
    snapshotRange() {
      called++;
      return history;
    },
  };
  const reader = new SqlSession({ access: 'restricted' })
    .register('orders', provider)
    .register('authorized_history', history);
  for (const sql of [
    'SELECT * FROM orders.snapshots',
    'SELECT * FROM orders VERSION AS OF 42',
    "SELECT * FROM orders TIMESTAMP AS OF '2026-01-01T00:00:00Z'",
    'SELECT * FROM TABLE_CHANGES(orders, 1, 42)',
    'SELECT * FROM TABLE_APPENDS(orders, 1, 42)',
    'EXPLAIN ANALYZE SELECT * FROM orders.snapshots',
  ]) {
    await assert.rejects(reader.query(sql), (error) =>
      getSqlErrorCode(error) === 'ACCESS_DENIED');
  }
  const allowed = await reader.query('SELECT * FROM authorized_history');
  assert.deepEqual(allowed.rows, [[42]]);
  assert.equal(called, 0);

  const full = new SqlSession().register('orders', provider);
  const metadata = await full.query('SELECT * FROM orders.snapshots');
  assert.deepEqual(metadata.rows, [[42]]);
  assert.equal(called, 1);
});

test('invalid access settings fail instead of selecting full access', () => {
  const options: SqlSessionOptions = {};
  Object.defineProperty(options, 'access', { value: 'read-only' });
  assert.throws(() => new SqlSession(options), { sqlCode: 'INVALID_ARGUMENT' });
});

test('restricted SQL size and token defaults apply before planning', async () => {
  const reader = new SqlSession({ access: 'restricted' });
  const oversized = '/*' + 'x'.repeat(16_384) + '*/ SELECT * FROM private';
  const items = Array.from({ length: 513 }, () => '1');
  const manyTokens = 'SELECT ' + items.join(',');
  const statements: readonly [string, string][] = [
    [oversized, 'maxSqlLength'], [manyTokens, 'maxSqlTokens'],
  ];
  for (const [sql, limitName] of statements) {
    const error = { sqlCode: 'LIMIT_EXCEEDED', limitName, operator: 'Parser' };
    await assert.rejects(reader.query(sql), error);
    await assert.rejects(reader.stream(sql), error);
    await assert.rejects(reader.explain(sql), error);
    await assert.rejects(reader.explainAnalyze(sql), error);
  }
  const sql = 'SELECT /* ignored */ 1';
  const exact = new SqlSession({
    access: 'restricted', limits: { maxSqlLength: sql.length, maxSqlTokens: 2 },
  });
  assert.deepEqual((await exact.query(sql)).rows, [[1]]);
  const full = new SqlSession();
  assert.equal((await full.query(manyTokens)).columns.length, 513);
});

test('restricted output limits cover streams and analyzed queries', async () => {
  const reader = new SqlSession({
    access: 'restricted', limits: { maxResultRows: 1 },
  }).register('orders', orders);
  const sql = 'SELECT id FROM orders';
  const error = { sqlCode: 'LIMIT_EXCEEDED', limitName: 'maxResultRows' };
  const { rows } = await reader.stream(sql);
  const iterator = rows[Symbol.asyncIterator]();
  assert.deepEqual(await iterator.next(), { value: [1], done: false });
  await assert.rejects(Promise.resolve(iterator.next()), error);
  await assert.rejects(reader.explainAnalyze(sql), error);
  await assert.rejects(reader.query(`EXPLAIN ANALYZE ${sql}`), error);
  assert.equal((await reader.explainAnalyze(sql + ' LIMIT 1')).outputRows, 1n);
  const sorted = await reader.explainAnalyze(sql + ' ORDER BY id LIMIT 1');
  assert(sorted.peakWorkingMemoryBytes);
  const full = new SqlSession({ limits: { maxResultRows: 1 } })
    .register('orders', orders);
  assert.equal((await full.explainAnalyze(sql)).outputRows, 2n);
  assert.deepEqual(await Array.fromAsync((await full.stream(sql)).rows),
    [[1], [2]]);
});

test('restricted sessions apply default result and scan caps', async () => {
  const columns = orders.columns.slice(0, 1);
  const table = memorySource(columns,
    Array.from({ length: 10_001 }, () => [1]));
  const reader = new SqlSession({ access: 'restricted' })
    .register('t', table)
    .register('large', {
      columns,
      async *scan() {
        yield { rowCount: 1_000_001, vectors: [{
          get: () => assert.fail('The over-budget batch should stay unread'),
        }] };
      },
    });
  const { rows } = await reader.stream('SELECT id FROM t');
  await assert.rejects(Array.fromAsync(rows), {
    sqlCode: 'LIMIT_EXCEEDED', limitName: 'maxResultRows', limit: 10_000,
    actual: 10_001,
  });
  await assert.rejects(reader.query('SELECT id FROM large'), {
    sqlCode: 'LIMIT_EXCEEDED', limitName: 'maxScannedRows', limit: 1_000_000,
    actual: 1_000_001,
  });
});

test('scan limits are shared by statement scans and profiling entry points', async () => {
  let closed = 0;
  const reader = new SqlSession({
    access: 'restricted', limits: { maxScannedRows: 3 },
  }).register('orders', {
    ...orders,
    async *scan(request) {
      try {
        yield* orders.scan(request);
      } finally {
        closed++;
      }
    },
    async countRows() {
      assert.fail('Bounded scans require row counts from their batches');
    },
  });
  const sql = 'SELECT id FROM orders';
  const union = `${sql} UNION ALL ${sql}`;
  const error = {
    sqlCode: 'LIMIT_EXCEEDED', limitName: 'maxScannedRows', operator: 'Scan',
    limit: 3, actual: 4,
  };
  await reader.explain(union);
  assert.equal(closed, 0);
  await assert.rejects(reader.query(union), error);
  await assert.rejects(reader.explainAnalyze(union), error);
  await assert.rejects(reader.query(`EXPLAIN ANALYZE ${union}`), error);
  assert.equal(closed, 6);
  const signal = new AbortController().signal;
  const counts = await Promise.all([
    reader.query('SELECT COUNT(*) FROM orders', { signal }),
    reader.query('SELECT COUNT(*) FROM orders', { signal }),
  ]);
  assert.deepEqual(counts.map(({ rows }) => rows), [[[2n]], [[2n]]]);
});

test('a scan limit applies before a provider batch is read by an operator', async () => {
  const guarded = new SqlSession({ limits: { maxScannedRows: 1 } })
    .register('orders', {
      ...orders,
      async *scan({ columns, collectPartitions }) {
        assert.equal(collectPartitions, undefined);
        yield { rowCount: 2, vectors: columns.map(() => ({
          get() {
            assert.fail('The over-budget batch should stay unread');
          },
        })) };
      },
      exposesDecimalCoefficients: true,
      async runColumnPartitions() {
        assert.fail('A scan limit requires iterator-based execution');
      },
    });
  await assert.rejects(guarded.query(
    'SELECT id FROM orders ORDER BY id LIMIT 1',
  ), { sqlCode: 'LIMIT_EXCEEDED', limitName: 'maxScannedRows' });
});

test('restricted sessions enforce a ceiling on SQL recursion overrides', async () => {
  const sql = 'WITH RECURSIVE t(n) MAX RECURSION LEVEL 120 AS (' +
    'SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 101) SELECT * FROM t';
  const reader = new SqlSession({ access: 'restricted' });
  await assert.rejects(reader.query(sql), {
    sqlCode: 'LIMIT_EXCEEDED', limitName: 'maxRecursionLevel', limit: 100,
    actual: 101,
  });
  assert.equal((await new SqlSession().query(sql)).rows.length, 101);
});
