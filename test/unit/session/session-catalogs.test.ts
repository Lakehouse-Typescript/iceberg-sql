import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryTable, SqlSession } from '../../../src/index.ts';
import type { SqlCatalog } from '../../../src/iceberg/catalog/catalog.ts';
import type {
  IcebergScanTable,
  TableProvider,
} from '../../../src/table-source/source.ts';

function catalog(overrides: Partial<SqlCatalog> = {}): SqlCatalog {
  return {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      throw new Error('Unexpected table load');
    },
    ...overrides,
  };
}

test('lists catalog namespaces and tables at root and nested locations', async () => {
  const namespaceParents: string[][] = [];
  const tableParents: string[][] = [];
  const db = new SqlSession().attachCatalog(
    'lake',
    catalog({
      listNamespaces(parent) {
        namespaceParents.push([...parent]);
        return parent.length ? [['nested']] : [['reporting']];
      },
      listTables(namespace) {
        tableParents.push([...namespace]);
        return [{ namespace, name: 'events' }];
      },
    }),
    ['bound'],
  );

  assert.deepEqual((await db.query('SHOW TABLES')).rows, [
    ['bound', 'events'],
  ]);
  assert.deepEqual((await db.query('SHOW TABLES IN lake.reporting')).rows, [
    ['reporting', 'events'],
  ]);
  assert.deepEqual((await db.query('SHOW NAMESPACES IN lake')).rows, [
    ['reporting'],
  ]);
  assert.deepEqual(
    (await db.query('SHOW NAMESPACES IN lake.reporting')).rows,
    [['nested']],
  );
  assert.deepEqual(namespaceParents, [[], ['reporting']]);
  assert.deepEqual(tableParents, [['bound'], ['reporting']]);
});

test('creates namespaces and tables and skips existing objects when requested', async () => {
  const alreadyExists = Object.assign(new Error('Already exists'), {
    icebergCode: 'CATALOG_ALREADY_EXISTS',
  });
  const created: unknown[][] = [];
  let tableExists = false;
  const db = new SqlSession().attachCatalog('lake', catalog({
    createNamespace(namespace) {
      created.push(['namespace', namespace]);
    },
    async createTable(id, definition) {
      created.push(['table', id, definition]);
      if (tableExists) {
        throw alreadyExists;
      }
      tableExists = true;
      return { metadataLocation: 's3://warehouse/events/metadata/v1.json' };
    },
  }));

  assert.deepEqual(await db.execute('CREATE NAMESPACE lake.reporting'), {
    kind: 'ddl', command: 'create-namespace', status: 'applied',
  });
  assert.deepEqual(await db.execute(
    'CREATE TABLE lake.reporting.events (id INT)',
  ), {
    kind: 'ddl',
    command: 'create-table',
    status: 'applied',
    metadataLocation: 's3://warehouse/events/metadata/v1.json',
  });
  assert.deepEqual(await db.execute(
    'CREATE TABLE IF NOT EXISTS lake.reporting.events (id INT)',
  ), { kind: 'ddl', command: 'create-table', status: 'skipped' });
  assert.deepEqual(created[0], ['namespace', ['reporting']]);
  assert.deepEqual(created[1]?.[1], {
    namespace: ['reporting'],
    name: 'events',
  });
});

test('creates and replaces tables from query rows', async () => {
  const published: {
    operation: string; id: unknown; rows: readonly unknown[];
  }[] = [];
  const db = new SqlSession().attachCatalog('lake', catalog({
    async createTableAs(id, _definition, rows) {
      const input = await Array.fromAsync(rows);
      published.push({ operation: 'create', id, rows: input });
      return { metadataLocation: 's3://warehouse/copy/metadata/v1.json' };
    },
    async createOrReplaceTableAs(id, _definition, rows) {
      const input = await Array.fromAsync(rows);
      published.push({ operation: 'replace', id, rows: input });
      return { metadataLocation: 's3://warehouse/copy/metadata/v2.json' };
    },
  }));

  assert.deepEqual(await db.execute(
    'CREATE TABLE lake.copy USING ICEBERG AS SELECT 1 AS id',
  ), {
    kind: 'ddl',
    command: 'create-table-as',
    status: 'applied',
    rowsWritten: 1n,
    metadataLocation: 's3://warehouse/copy/metadata/v1.json',
  });
  assert.deepEqual(await db.execute(
    'CREATE OR REPLACE TABLE lake.copy USING ICEBERG AS SELECT 2 AS id',
  ), {
    kind: 'ddl',
    command: 'create-or-replace-table-as',
    status: 'applied',
    rowsWritten: 1n,
    metadataLocation: 's3://warehouse/copy/metadata/v2.json',
  });
  assert.deepEqual(published.map(({ operation, id, rows }) => [
    operation, id, rows,
  ]), [
    ['create', { namespace: ['default'], name: 'copy' }, [{ id: 1 }]],
    ['replace', { namespace: ['default'], name: 'copy' }, [{ id: 2 }]],
  ]);
});

test('resolves repeated catalog table references with a single load', async () => {
  let loads = 0;
  const table: IcebergScanTable = {
    schema: { fields: [{ name: 'id', type: 'int' }] },
    async *scanColumns({ columns }) {
      yield {
        rowCount: 1,
        columns: Object.fromEntries(columns.map((name) => [name, [7]])),
      };
    },
  };
  const db = new SqlSession().attachCatalog('lake', catalog({
    async loadTable() {
      loads++;
      return table;
    },
  }));

  assert.deepEqual((await db.query(
    'SELECT a.id FROM lake.default.events a ' +
      'JOIN lake.default.events b ON a.id = b.id',
  )).rows, [[7]]);
  assert.equal(loads, 1);
});

test('resolves metadata tables attached to registered providers', async () => {
  const history = memoryTable(
    [{ name: 'snapshot_id', type: 'bigint' }], [[42n]],
  );
  const provider: TableProvider = {
    ...memoryTable([{ name: 'id', type: 'integer' }], [[1]]),
    metadataTable(name) {
      return name === 'snapshots' ? history : undefined;
    },
  };
  const db = new SqlSession()
    .register('orders', provider)
    .attachCatalog('lake', catalog());

  assert.deepEqual(
    (await db.query('SELECT snapshot_id FROM orders.snapshots')).rows,
    [[42n]],
  );
});

test('falls back from missing catalog metadata tables to their parent table', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const loads: string[] = [];
  const table: IcebergScanTable = {
    schema: { fields: [{ name: 'id', type: 'int' }] },
    async *scanColumns() {},
    async *scanMetadata(name) {
      assert.equal(name, 'files');
      yield { file_path: 'data/part-0001.parquet' };
    },
  };
  const db = new SqlSession().attachCatalog('lake', catalog({
    async loadTable(id) {
      loads.push(id.name);
      if (id.name === 'files') {
        throw missing;
      }
      return table;
    },
  }));

  assert.deepEqual((await db.query(
    'SELECT file_path FROM lake.default.events.files',
  )).rows, [['data/part-0001.parquet']]);
  assert.deepEqual(loads, ['files', 'events']);
});

test('reports unsupported catalog creation operations', async () => {
  const db = new SqlSession().attachCatalog('lake', catalog());

  await assert.rejects(
    db.execute('CREATE NAMESPACE lake.reporting'),
    {
      sqlCode: 'UNSUPPORTED_FEATURE',
      message: 'The catalog does not support CREATE NAMESPACE',
    },
  );
  await assert.rejects(
    db.execute('CREATE TABLE lake.events (id INT)'),
    {
      sqlCode: 'UNSUPPORTED_FEATURE',
      message: 'The catalog does not support CREATE TABLE',
    },
  );
  await assert.rejects(
    db.execute('CREATE TABLE lake.copy USING ICEBERG AS SELECT 1 AS id'),
    {
      sqlCode: 'UNSUPPORTED_FEATURE',
      message: 'The catalog does not support atomic CREATE TABLE AS SELECT',
    },
  );
  await assert.rejects(
    db.execute(
      'CREATE OR REPLACE TABLE lake.copy USING ICEBERG AS SELECT 1 AS id',
    ),
    {
      sqlCode: 'UNSUPPORTED_FEATURE',
      message: 'The catalog does not support atomic CREATE OR REPLACE ' +
        'TABLE AS SELECT',
    },
  );
});
