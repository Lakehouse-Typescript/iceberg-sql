import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SqlSession } from '../../../src/index.ts';
import type { IcebergScanTable, QueryResult } from '../../../src/index.ts';

function profileRows({ columns, rows }: QueryResult) {
  return rows.map((row) =>
    Object.fromEntries(columns.map(({ name }, index) => [name, row[index]])),
  );
}

test('analyzes planning, first row and completion on both entry points', async () => {
  const table = {
    schema: { fields: [{ name: 'id', type: 'int' }] },
    async *scanColumns({ columns }) {
      const batch = (id: number) => ({
        rowCount: 1,
        columns: Object.fromEntries(columns.map((name) => [name, [id]])),
      });
      yield batch(1);
      await delay(20);
      yield batch(2);
    },
  } satisfies IcebergScanTable;
  const db = new SqlSession().attachCatalog('lake', {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      await delay(20);
      return table;
    },
  });
  const sql = 'SELECT id FROM lake.default.events';
  const plan = await db.explainAnalyze(sql);
  assert.equal(plan.outputRows, 2n);
  assert(typeof plan.planningMs === 'number' && plan.planningMs >= 10);
  assert(typeof plan.firstRowMs === 'number' && plan.firstRowMs >= 0);
  assert(typeof plan.executionMs === 'number');
  assert(plan.executionMs - plan.firstRowMs >= 10);

  const [root, scan] = profileRows(await db.query(`EXPLAIN ANALYZE ${sql}`));
  assert(root);
  assert.equal(root.output_rows, 2n);
  assert(typeof root.planning_ms === 'number' && root.planning_ms >= 10);
  assert(typeof root.first_row_ms === 'number' && root.first_row_ms >= 0);
  assert(typeof root.execution_ms === 'number');
  assert(root.execution_ms - root.first_row_ms >= 10);
  assert.equal(scan?.operator, 'Scan');
  assert.equal(scan.planning_ms, null);
  assert.equal(scan.execution_ms, null);
  assert.equal(scan.first_row_ms, null);
  assert.equal(scan.storage_paths_read, null);

  const empty = 'SELECT 1 WHERE FALSE';
  assert.equal((await db.explainAnalyze(empty)).firstRowMs, undefined);
  const [emptyRoot] = profileRows(await db.query(`EXPLAIN ANALYZE ${empty}`));
  assert.equal(emptyRoot?.first_row_ms, null);
});

test('reports distinct storage paths separately from data files', async () => {
  const db = new SqlSession().attachCatalog('lake', {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return {
        schema: { fields: [{ name: 'id', type: 'int' }] },
        async *scanColumns({ readObserver, dataFileObserver }) {
          dataFileObserver?.('data');
          dataFileObserver?.('cached');
          readObserver?.('data', 7);
          readObserver?.('data', 11);
          readObserver?.('delete', 13);
          readObserver?.('empty', 0);
          yield { rowCount: 1, columns: { id: [1] } };
        },
      } satisfies IcebergScanTable;
    },
  });
  const sql = 'SELECT id FROM lake.default.events';
  const scan = (await db.explainAnalyze(sql)).inputs?.[0];
  assert.equal(scan?.operator, 'Scan');
  assert.equal(scan.storagePathsRead, 2n);
  assert.equal(scan.filesRead, 1n);
  assert.equal(scan.bytesRead, 31n);
  const [, scanRow] = profileRows(await db.query(`EXPLAIN ANALYZE ${sql}`));
  assert.equal(scanRow?.storage_paths_read, 2n);
});

test('preserves the cancellation reason when a scan finishes without a row', async () => {
  const abort = new AbortController();
  const reason = new Error('Canceled during an empty scan');
  const table = {
    schema: { fields: [{ name: 'id', type: 'int' }] },
    async *scanColumns() {
      abort.abort(reason);
      yield* [];
    },
  } satisfies IcebergScanTable;
  const db = new SqlSession().attachCatalog('lake', {
    listNamespaces: () => [],
    listTables: () => [],
    loadTable: async () => table,
  });
  await assert.rejects(
    db.explainAnalyze('SELECT id FROM lake.default.events', {
      signal: abort.signal,
    }),
    (error) => error === reason,
  );
});
