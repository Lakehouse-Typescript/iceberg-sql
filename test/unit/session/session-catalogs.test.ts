import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryTable, SqlSession } from '../../../src/index.ts';
import type {
  CatalogTable,
  CatalogView,
  SqlCatalog,
  SqlViewDefinition,
} from '../../../src/iceberg/catalog/catalog.ts';
import {
  loadCatalogProvider,
} from '../../../src/session/session-catalog-views.ts';
import { resolveTables } from '../../../src/session/session-catalogs.ts';
import { resolveLimits } from '../../../src/runtime/limits.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import { tableKey } from '../../../src/session/table-references.ts';
import type {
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

function catalogView(
  sql: string,
  defaultCatalog: string | null = 'lake',
): CatalogView {
  return {
    metadata: {
      'view-uuid': 'view-uuid',
      'format-version': 1,
      location: 's3://warehouse/views/daily',
      schemas: [{
        type: 'struct',
        'schema-id': 0,
        fields: [{ id: 1, name: 'id', type: 'int' }],
      }],
      'current-version-id': 1,
      versions: [{
        'version-id': 1,
        'schema-id': 0,
        representations: [{ type: 'sql', dialect: 'iceberg-sql', sql }],
        ...(defaultCatalog === null
          ? {}
          : { 'default-catalog': defaultCatalog }),
        'default-namespace': ['reporting'],
      }],
    },
    metadataLocation: 's3://warehouse/views/daily/metadata/v1.json',
  };
}

function viewWithMetadata(
  view: CatalogView,
  overrides: Partial<CatalogView['metadata']>,
): CatalogView {
  return { ...view, metadata: { ...view.metadata, ...overrides } };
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
  assert.deepEqual((await db.query('SHOW NAMESPACES IN lake')).rows, [
    ['reporting'],
  ]);
});

test('keeps registered mutation targets during catalog resolution', async () => {
  const table = memoryTable([{ name: 'id', type: 'integer' }], [[1]]);
  const tables = new Map([[tableKey({ name: 'target' }), table]]);
  const binding = { catalog: catalog(), namespace: [], name: 'lake' };
  const catalogs = new Map([['lake', binding]]);

  for (const sql of ['INSERT INTO target VALUES (2)', 'DELETE FROM target']) {
    const statement = parseSql(sql);
    assert.equal(
      (await resolveTables(tables, catalogs, statement)).get(
        tableKey({ name: 'target' }),
      ),
      table,
    );
  }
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

test('creates, skips, and queries catalog SQL views', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  let stored: CatalogView | undefined;
  let definition: SqlViewDefinition | undefined;
  const db = new SqlSession().attachCatalog('lake', catalog({
    async loadTable() {
      throw missing;
    },
    async loadView() {
      if (!stored) {
        throw missing;
      }
      return stored;
    },
    async createView(_id, value) {
      definition = value;
      stored = catalogView(value.representations[0]?.sql ?? '');
      return stored;
    },
  }), ['reporting']);

  assert.deepEqual(await db.execute(
    'CREATE VIEW lake.reporting.daily AS SELECT 7 AS id',
  ), {
    kind: 'ddl',
    command: 'create-view',
    status: 'applied',
    metadataLocation: 's3://warehouse/views/daily/metadata/v1.json',
  });
  assert.equal(definition?.representations[0]?.sql, 'SELECT 7 AS id');
  assert.deepEqual(definition?.defaultNamespace, ['reporting']);
  assert.equal(definition?.defaultCatalog, 'lake');
  assert.deepEqual(await db.execute(
    'CREATE VIEW IF NOT EXISTS lake.reporting.daily AS SELECT 8 AS id',
  ), { kind: 'ddl', command: 'create-view', status: 'skipped' });
  assert.deepEqual((await db.query(
    'SELECT id FROM lake.reporting.daily',
  )).rows, [[7]]);
});

test('loads callable catalog append tables through the writable source', async () => {
  const base: CatalogTable = {
    schema: { fields: [{ name: 'id', type: 'int' }] },
    async *scanColumns({ columns }) {
      yield {
        rowCount: 1,
        columns: Object.fromEntries(columns.map((name) => [name, [7]])),
      };
    },
  };
  const notCallable = { ...base, append: undefined } as unknown as CatalogTable;
  const callable: CatalogTable & { append(): Promise<CatalogTable> } = {
    ...base,
    async append() {
      return callable;
    },
  };

  for (const table of [notCallable, callable]) {
    const db = new SqlSession().attachCatalog('lake', catalog({
      async loadTable() {
        return table;
      },
    }));
    assert.deepEqual((await db.query(
      'SELECT id FROM lake.reporting.events',
    )).rows, [[7]]);
  }
});

test('uses the loadTable error when a matching catalog view is missing', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const db = new SqlSession().attachCatalog('lake', catalog({
    async loadTable() {
      throw missing;
    },
    async loadView() {
      throw missing;
    },
  }));

  await assert.rejects(
    db.query('SELECT id FROM lake.reporting.daily'),
    (error) => error === missing,
  );

  const unavailable = new Error('Catalog view lookup failed');
  const unavailableDb = new SqlSession().attachCatalog('lake', catalog({
    async loadTable() {
      throw missing;
    },
    async loadView() {
      throw unavailable;
    },
  }));
  await assert.rejects(
    unavailableDb.query('SELECT id FROM lake.reporting.daily'),
    (error) => error === unavailable,
  );
});

test('uses the outer signal when a catalog view scan has no request signal', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const sourceCatalog = catalog({
    async loadTable() {
      throw missing;
    },
    async loadView() {
      return catalogView('SELECT 7 AS id');
    },
  });
  const binding = {
    catalog: sourceCatalog,
    namespace: ['reporting'],
    name: 'lake',
  };
  const catalogs = new Map([['lake', binding]]);
  const signal = new AbortController().signal;
  const provider = await loadCatalogProvider(
    new Map(),
    catalogs,
    sourceCatalog,
    binding,
    { namespace: ['reporting'], name: 'daily' },
    signal,
    resolveLimits(undefined, false),
    new Map(),
    [],
    async (tables) => tables,
  );
  const batches = await Array.fromAsync(provider.scan({
    columns: provider.columns,
  }));
  assert.equal(batches[0]?.vectors[0]?.get(0), 7);
});

test('skips CREATE VIEW when its name already belongs to a table', async () => {
  let createCalls = 0;
  const table: CatalogTable = {
    schema: { fields: [{ name: 'id', type: 'int' }] },
    async *scanColumns() {},
  };
  const db = new SqlSession().attachCatalog('lake', catalog({
    async loadTable() {
      return table;
    },
    async createView() {
      createCalls++;
      return catalogView('SELECT 1 AS id');
    },
  }));

  assert.deepEqual(await db.execute(
    'CREATE VIEW IF NOT EXISTS lake.reporting.daily AS SELECT 1 AS id',
  ), { kind: 'ddl', command: 'create-view', status: 'skipped' });
  assert.equal(createCalls, 0);
});

test('creates IF NOT EXISTS views when the catalog cannot load views', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  let creates = 0;
  const db = new SqlSession().attachCatalog('lake', catalog({
    async loadTable() {
      throw missing;
    },
    async createView() {
      creates++;
      return catalogView('SELECT 1 AS id');
    },
  }));

  assert.deepEqual(await db.execute(
    'CREATE VIEW IF NOT EXISTS lake.reporting.daily AS SELECT 1 AS id',
  ), {
    kind: 'ddl',
    command: 'create-view',
    status: 'applied',
    metadataLocation: 's3://warehouse/views/daily/metadata/v1.json',
  });
  assert.equal(creates, 1);
});

test('propagates catalog lookup errors while checking existing views', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const unavailable = Object.assign(new Error('Catalog unavailable'), {
    status: 503,
  });
  const catalogs = [
    catalog({
      async loadTable() {
        throw unavailable;
      },
      async createView() {
        return catalogView('SELECT 1 AS id');
      },
    }),
    catalog({
      async loadTable() {
        throw missing;
      },
      async loadView() {
        throw unavailable;
      },
      async createView() {
        return catalogView('SELECT 1 AS id');
      },
    }),
  ];

  for (const value of catalogs) {
    const db = new SqlSession().attachCatalog('lake', value);
    await assert.rejects(db.execute(
      'CREATE VIEW IF NOT EXISTS lake.reporting.daily AS SELECT 1 AS id',
    ), { message: 'Catalog unavailable' });
  }
});

test('rejects invalid or unattached catalog view metadata', async () => {
  const base = catalogView('SELECT 1 AS id');
  const schema = base.metadata.schemas[0];
  const version = base.metadata.versions[0];
  assert(schema);
  assert(version);
  const cases: readonly [CatalogView, string][] = [
    [viewWithMetadata(base, { 'current-version-id': 2 }), 'INVALID_RESPONSE'],
    [viewWithMetadata(base, { schemas: [] }), 'INVALID_RESPONSE'],
    [viewWithMetadata(base, {
      versions: [{
        ...version,
        representations: [{ type: 'sql', dialect: 'other', sql: 'SELECT 1' }],
      }],
    }), 'UNSUPPORTED_FEATURE'],
    [catalogView('CREATE TABLE items (id INT)'), 'INVALID_RESPONSE'],
    [viewWithMetadata(base, {
      schemas: [{ ...schema, fields: [] }],
    }), 'INVALID_RESPONSE'],
    [viewWithMetadata(base, {
      schemas: [{
        ...schema,
        fields: [
          { id: 1, name: 'id', type: 'int' },
          { id: 2, name: 'ID', type: 'int' },
        ],
      }],
      versions: [{
        ...version,
        representations: [{
          type: 'sql', dialect: 'iceberg-sql',
          sql: 'SELECT 1 AS id, 2 AS other_id',
        }],
      }],
    }), 'INVALID_RESPONSE'],
    [catalogView('SELECT 1 AS id', 'unattached'), 'CATALOG_NOT_FOUND'],
  ];

  for (const [view, sqlCode] of cases) {
    const missing = Object.assign(new Error('Table not found'), {
      status: 404,
    });
    const db = new SqlSession().attachCatalog('lake', catalog({
      async loadTable() {
        throw missing;
      },
      async loadView() {
        return view;
      },
    }));
    await assert.rejects(
      db.query('SELECT id FROM lake.reporting.daily'),
      { sqlCode },
    );
  }
});

test('uses the source catalog when a view omits its default catalog', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const db = new SqlSession().attachCatalog('lake', catalog({
    async loadTable() {
      throw missing;
    },
    async loadView() {
      return catalogView('SELECT 5 AS id', null);
    },
  }));

  assert.deepEqual((await db.query(
    'SELECT id FROM lake.reporting.daily',
  )).rows, [[5]]);
});

test('uses a view default catalog and reuses repeated table loads', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  let loads = 0;
  const table: CatalogTable = {
    schema: { fields: [{ name: 'id', type: 'int' }] },
    async *scanColumns({ columns }) {
      yield {
        rowCount: 1,
        columns: Object.fromEntries(columns.map((name) => [name, [7]])),
      };
    },
  };
  const db = new SqlSession()
    .attachCatalog('lake', catalog({
      async loadTable() {
        throw missing;
      },
      async loadView() {
        return catalogView(
          'SELECT a.id AS id FROM archive.reporting.events a ' +
            'JOIN archive.events b ON a.id = b.id',
          'archive',
        );
      },
    }), ['reporting'])
    .attachCatalog('archive', catalog({
      async loadTable() {
        loads++;
        return table;
      },
    }), ['reporting']);

  assert.deepEqual((await db.query(
    'SELECT id FROM lake.reporting.daily',
  )).rows, [[7]]);
  assert.equal(loads, 1);
});

test('skips concurrent CREATE VIEW conflicts when requested', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const exists = Object.assign(new Error('Already exists'), { status: 409 });
  const db = new SqlSession().attachCatalog('lake', catalog({
    async loadTable() {
      throw missing;
    },
    async loadView() {
      throw missing;
    },
    async createView() {
      throw exists;
    },
  }));

  assert.deepEqual(await db.execute(
    'CREATE VIEW IF NOT EXISTS lake.reporting.daily AS SELECT 5 AS id',
  ), { kind: 'ddl', command: 'create-view', status: 'skipped' });
});

test('propagates catalog CREATE VIEW failures when skipping was not requested', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const failure = new Error('Catalog write failed');
  const db = new SqlSession().attachCatalog('lake', catalog({
    async loadTable() {
      throw missing;
    },
    async createView() {
      throw failure;
    },
  }));

  await assert.rejects(
    db.execute('CREATE VIEW lake.reporting.daily AS SELECT 5 AS id'),
    (error) => error === failure,
  );
});

test('rejects circular catalog SQL views', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const db = new SqlSession().attachCatalog('lake', catalog({
    async loadTable() {
      throw missing;
    },
    async loadView() {
      return catalogView('SELECT id FROM lake.reporting.daily');
    },
  }));

  await assert.rejects(
    db.query('SELECT id FROM lake.reporting.daily'),
    {
      sqlCode: 'INVALID_OPERATION',
      message: 'Circular SQL view reference: reporting.daily',
    },
  );
});

test('streams large catalog views in full and partial batches', async () => {
  const inputRows = Array.from({ length: 1_025 }, (_, id) => [id]);
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const db = new SqlSession()
    .register('input', memoryTable([
      { name: 'id', type: 'integer' },
    ], inputRows))
    .attachCatalog('lake', catalog({
      async loadTable() {
        throw missing;
      },
      async loadView() {
        return catalogView('SELECT id FROM input');
      },
    }));

  const rows = (await db.query(
    'SELECT id FROM lake.reporting.daily',
  )).rows;
  assert.equal(rows.length, 1_025);
  assert.deepEqual(rows[0], [0]);
  assert.deepEqual(rows[1_024], [1_024]);
});

test('resolves repeated catalog table references with a single load', async () => {
  let loads = 0;
  const table: CatalogTable = {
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
  const table: CatalogTable = {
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

test('preserves the catalog metadata error when its parent has no metadata table', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const table: CatalogTable = {
    schema: { fields: [{ name: 'id', type: 'int' }] },
    async *scanColumns() {},
  };
  const db = new SqlSession().attachCatalog('lake', catalog({
    async loadTable(id) {
      if (id.name === 'files') {
        throw missing;
      }
      return table;
    },
  }));

  await assert.rejects(
    db.query('SELECT file_path FROM lake.default.events.files'),
    (error) => error === missing,
  );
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
  await assert.rejects(
    db.execute('CREATE VIEW lake.events AS SELECT 1 AS id'),
    {
      sqlCode: 'UNSUPPORTED_FEATURE',
      message: 'The catalog does not support CREATE VIEW',
    },
  );
});
