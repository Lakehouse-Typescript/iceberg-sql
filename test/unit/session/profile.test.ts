import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SqlSession } from '../../../src/index.ts';
import type { IcebergScanTable, QueryResult } from '../../../src/index.ts';
import { flattenBatches } from '../../../src/query-plan/plan.ts';
import type { Relation, RowBatch } from '../../../src/query-plan/plan.ts';
import {
  analyzePlan,
  measureRows,
  profileRepeatedPlan,
  profiled,
  scanTelemetry,
} from '../../../src/runtime/profile.ts';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import type { SqlRow } from '../../../src/values/values.ts';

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

test('reports scan and exact-count read telemetry', async () => {
  const db = new SqlSession().attachCatalog('lake', {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return {
        schema: { fields: [{ name: 'id', type: 'int' }] },
        async *scanColumns({
          readObserver,
          dataFileObserver,
        }) {
          dataFileObserver?.('data');
          dataFileObserver?.('cached');
          readObserver?.('data', 7);
          readObserver?.('data', 11);
          readObserver?.('delete', 13);
          readObserver?.('empty', 0);
          yield { rowCount: 1, columns: { id: [1] } };
        },
        async countRows({
          readObserver,
          dataFileObserver,
          metricsReporter,
        } = {}) {
          dataFileObserver?.('count.parquet');
          readObserver?.('count.parquet', 12);
          metricsReporter?.({ skippedDataFiles: 2 });
          return 9n;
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

  const profile = await db.explainAnalyze(
    'SELECT count(*) FROM lake.default.events',
  );
  const countScan = profile.inputs?.[0];
  assert.equal(profile.outputRows, 1n);
  assert.equal(countScan?.operator, 'Scan');
  assert.equal(countScan?.filesRead, 1n);
  assert.equal(countScan?.storagePathsRead, 1n);
  assert.equal(countScan?.bytesRead, 12n);
  assert.equal(countScan?.filesPruned, 2n);
});

test('profiles asynchronous row batches and closes an interrupted batch', async () => {
  let view: Relation;
  const columns: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer' },
  ];
  const source: Relation = {
    columns,
    plan: { operator: 'AsyncBatches' },
    batches: async function*(): AsyncGenerator<
      RowBatch<SqlRow>, void, unknown
    > {
      yield (async function*(): AsyncGenerator<SqlRow, void, unknown> {
        yield [1];
        yield [2];
      })();
    },
    async *rows(signal) {
      const read = view.batches;
      if (read) {
        yield* flattenBatches(read(signal), signal);
      }
    },
  };
  view = profiled(source);

  const profile = await analyzePlan(view);
  assert.equal(profile.outputRows, 2n);

  const abort = new AbortController();
  const reason = new Error('Stop after the first async batch row');
  let closed = false;
  const interrupted: Relation = {
    ...source,
    batches: async function*(): AsyncGenerator<
      RowBatch<SqlRow>, void, unknown
    > {
      yield (async function*(): AsyncGenerator<SqlRow, void, unknown> {
        try {
          yield [1];
          abort.abort(reason);
          yield [2];
        } finally {
          closed = true;
        }
      })();
    },
  };
  view = profiled(interrupted);
  await assert.rejects(
    analyzePlan(view, abort.signal), (error) => error === reason,
  );
  assert.equal(closed, true);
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

test('profiles repeated plan templates and leaves unused children at zero', async () => {
  const template = {
    operator: 'Repeated',
    inputs: [{ operator: 'TemplateChild' }],
  };
  const repeated = {
    operator: 'Repeated',
    inputs: [{ operator: 'DifferentChild' }],
  };
  const mismatch = { operator: 'Mismatch' };
  const relation: Relation = {
    columns: [],
    plan: { operator: 'Root', inputs: [template, { operator: 'Unused' }] },
    async *rows(signal) {
      assert(signal);
      profileRepeatedPlan(template, template, signal);
      profileRepeatedPlan(repeated, template, signal);
      profileRepeatedPlan(mismatch, template, signal);
      yield* measureRows(
        repeated,
        (async function* () { yield [1]; })(),
        signal,
      );
    },
  };

  const profile = await analyzePlan(relation);
  assert.equal(profile.inputs?.[0]?.outputRows, 1n);
  assert.equal(profile.inputs?.[0]?.loops, 1n);
  assert.equal(profile.inputs?.[1]?.outputRows, 0n);
  assert.equal(profile.inputs?.[1]?.loops, 0n);
});

test('reports unknown partition pruning without inventing a file count', async () => {
  const relation: Relation = {
    columns: [],
    plan: { operator: 'Scan' },
    async *rows(signal) {
      scanTelemetry(relation.plan, signal)?.metricsReporter({
        skippedDataFiles: 2,
        unknownPrunedDataFiles: true,
      });
      yield [1];
    },
  };

  const profile = await analyzePlan(relation);
  assert.equal(profile.filesRead, 0n);
  assert.equal(profile.filesPruned, undefined);
});

test('closes an interrupted async batch when its iterator has no return method', async () => {
  const abort = new AbortController();
  const reason = new Error('Stop an async batch without return');
  const batch: AsyncIterable<SqlRow, void, unknown> = {
    [Symbol.asyncIterator](): AsyncIterator<SqlRow, void, unknown> {
      let yielded = false;
      return {
        async next(): Promise<IteratorResult<SqlRow, void>> {
          if (yielded) {
            return { done: true, value: undefined };
          }
          yielded = true;
          abort.abort(reason);
          return { done: false, value: [1] };
        },
      };
    },
  };
  let view: Relation;
  const source: Relation = {
    columns: [],
    plan: { operator: 'NoReturnBatch' },
    batches: async function* (): AsyncGenerator<RowBatch, void, unknown> {
      yield batch;
    },
    async *rows(signal) {
      const batches = view.batches;
      if (batches) {
        yield* flattenBatches(batches.call(view, signal), signal);
      }
    },
  };
  view = profiled(source);

  await assert.rejects(
    analyzePlan(view, abort.signal),
    (error) => error === reason,
  );
});
