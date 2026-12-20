import assert from 'node:assert/strict';
import { test } from 'node:test';
import { icebergSource, memorySource, SqlSession } from '../../../src/index.ts';
import type {
  SqlCatalogTable,
  SqlCatalogView,
  SqlCatalog,
  SqlViewDefinition,
} from '../../../src/iceberg/catalog/catalog.ts';
import type {
  IcebergMutationTable,
} from '../../../src/iceberg/write/row-mutations.ts';
import type {
  IcebergRow,
} from '../../../src/iceberg/write/writable-table-source.ts';
import {
  loadCatalogProvider,
} from '../../../src/session/session-catalog-views.ts';
import { resolveTables } from '../../../src/session/session-catalogs.ts';
import {
  statementTables,
} from '../../../src/session/session-catalog-branches.ts';
import { resolveLimits } from '../../../src/runtime/limits.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import {
  registeredTableKey,
  tableKey,
} from '../../../src/session/table-references.ts';
import type {
  TableProviderWithCapabilities,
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
): SqlCatalogView {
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
  view: SqlCatalogView,
  overrides: Partial<SqlCatalogView['metadata']>,
): SqlCatalogView {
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
});

test('keeps registered mutation targets during catalog resolution', async () => {
  const table = memorySource([{ name: 'id', type: 'integer' }], [[1]]);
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
  let stored: SqlCatalogView | undefined;
  let definition: SqlViewDefinition | undefined;
  const db = new SqlSession()
    .attachCatalog('archive', catalog(), ['archive_reporting'])
    .attachCatalog('lake', catalog({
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
  const base: SqlCatalogTable = {
    schema: { fields: [{ name: 'id', type: 'int' }] },
    async *scanColumns({ columns }) {
      yield {
        rowCount: 1,
        columns: Object.fromEntries(columns.map((name) => [name, [7]])),
      };
    },
  };
  const notCallable: SqlCatalogTable = { ...base };
  assert.equal(
    Reflect.defineProperty(notCallable, 'append', { value: undefined }),
    true,
  );
  const callable: SqlCatalogTable & { append(): Promise<SqlCatalogTable> } = {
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
  const table: SqlCatalogTable = {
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
  const cases: readonly [SqlCatalogView, string][] = [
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
    [viewWithMetadata(base, {
      schemas: [{
        ...schema,
        fields: [{ id: 2, name: 'missing', type: 'int' }],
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
  const table: SqlCatalogTable = {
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

test('keeps stored view columns aligned when its table adds a column', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const view = viewWithMetadata(
    catalogView('SELECT * FROM lake.reporting.events'),
    {
      schemas: [{
        type: 'struct',
        'schema-id': 0,
        fields: [
          { id: 1, name: 'id', type: 'int' },
          { id: 3, name: 'label', type: 'string' },
        ],
      }],
    },
  );
  const table: SqlCatalogTable = {
    schema: {
      fields: [
        { id: 1, name: 'id', type: 'int' },
        { id: 2, name: 'added', type: 'string' },
        { id: 3, name: 'label', type: 'string' },
      ],
    },
    async *scanColumns({ columns }) {
      const values: Record<string, readonly unknown[]> = {
        id: [1],
        added: ['new'],
        label: ['kept'],
      };
      const columnsByName: Record<string, readonly unknown[]> = {};
      for (const name of columns) {
        columnsByName[name] = values[name] ?? [];
      }
      yield {
        rowCount: 1,
        columns: columnsByName,
      };
    },
  };
  const db = new SqlSession().attachCatalog('lake', catalog({
    async loadTable(id) {
      if (id.name === 'daily') {
        throw missing;
      }
      return table;
    },
    async loadView() {
      return view;
    },
  }), ['reporting']);

  assert.deepEqual((await db.query(
    'SELECT * FROM lake.reporting.daily',
  )).rows, [[1, 'kept']]);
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
    .register('input', memorySource([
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
  const table: SqlCatalogTable = {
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

test('reports unavailable metadata scans for registered Iceberg tables', async () => {
  const source = icebergSource({
    schema: { fields: [{ name: 'id', type: 'long' }] },
    metadata: { 'current-snapshot-id': 1n },
    async *scanColumns() {},
  });
  const db = new SqlSession().register('orders', source);
  await assert.rejects(
    db.query('SELECT * FROM orders.snapshots'),
    { sqlCode: 'UNSUPPORTED_FEATURE' },
  );
  await assert.rejects(
    db.query('SELECT * FROM missing.snapshots'),
    { sqlCode: 'TABLE_NOT_FOUND' },
  );
});

test('resolves metadata table suffixes against registered and physical tables', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const history = memorySource(
    [{ name: 'snapshot_id', type: 'bigint' }], [[42n]],
  );
  const provider: TableProviderWithCapabilities = {
    ...memorySource([{ name: 'id', type: 'integer' }], [[1]]),
    metadataTable(name) {
      return name === 'snapshots' ? history : undefined;
    },
  };
  const fallbackDb = new SqlSession()
    .register('orders', provider)
    .attachCatalog('lake', catalog({
      async loadTable() {
        throw missing;
      },
    }));

  assert.deepEqual(
    (await fallbackDb.query('SELECT snapshot_id FROM orders.snapshots')).rows,
    [[42n]],
  );

  const written: IcebergRow[] = [];
  const physical: SqlCatalogTable & IcebergMutationTable = {
    schema: {
      fields: [{ id: 1, name: 'snapshot_id', type: 'int', required: true }],
    },
    async *scanColumns({ columns }) {
      const values = written.map((row) => row.snapshot_id);
      yield {
        rowCount: values.length,
        columns: Object.fromEntries(columns.map((name) => [name, values])),
      };
    },
    async append(rows) {
      for await (const row of rows) {
        written.push(row);
      }
      return physical;
    },
  };
  const physicalDb = new SqlSession()
    .register('orders', provider)
    .attachCatalog('lake', catalog({
      async loadTable(id) {
        assert.deepEqual(id, {
          namespace: ['orders'],
          name: 'snapshots',
        });
        return physical;
      },
    }), ['shop']);

  assert.deepEqual(
    (await physicalDb.query('SELECT * FROM orders.snapshots')).rows,
    [],
  );
  await physicalDb.execute('INSERT INTO orders.snapshots VALUES (100)');
  assert.deepEqual(written.map((row) => row.snapshot_id), [100]);
  assert.deepEqual(
    (await physicalDb.query('SELECT * FROM orders.snapshots')).rows,
    [[100]],
  );
});

test('resolves and rebases catalog branch references through registered base tables', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const branch = memorySource([{ name: 'id', type: 'integer' }], [[2]]);
  const refs: string[] = [];
  const provider: TableProviderWithCapabilities = {
    ...memorySource([{ name: 'id', type: 'integer' }], [[1]]),
    atSnapshot({ ref }) {
      refs.push(ref ?? '');
      return branch;
    },
  };
  const loads: { namespace: readonly string[]; name: string }[] = [];
  const bindings = new Map([['lake', {
    catalog: catalog({
      async loadTable(id) {
        loads.push(id);
        throw missing;
      },
    }),
    namespace: ['reporting'],
    name: 'lake',
  }]]);
  const tables = new Map([
    [registeredTableKey('lake.reporting.events'), provider],
  ]);
  const statement = parseSql(
    'SELECT * FROM lake.reporting.events.branch_draft',
  );
  const reference = [...statementTables(statement).entries()][0];
  assert(reference);
  const [key, name] = reference;

  const resolved = await resolveTables(tables, bindings, statement);

  assert.deepEqual(loads, [{
    namespace: ['reporting', 'events'],
    name: 'branch_draft',
  }]);
  assert.deepEqual(refs, ['draft']);
  assert.equal(resolved.get(key), branch);
  assert.equal(Reflect.get(name, 'alias'), 'events');
  assert.equal(name.branchFallback, undefined);

  const insert = parseSql(
    'INSERT INTO lake.reporting.events.branch_draft VALUES (2)',
  );
  assert.equal(insert.type, 'insert');
  if (insert.type !== 'insert') {
    throw new Error('Expected an INSERT statement');
  }
  const branchKey = tableKey(insert.target);
  const loadStart = loads.length;
  const refStart = refs.length;

  const insertResolved = await resolveTables(tables, bindings, insert);

  assert.equal(insert.branch, 'draft');
  assert.equal(insert.target.name, 'events');
  assert.equal(insert.target.schema, 'lake.reporting');
  assert.deepEqual(insert.target.path, ['lake', 'reporting']);
  assert.equal(insert.target.branchFallback, undefined);
  assert.equal(insertResolved.get(branchKey), branch);
  assert.equal(insertResolved.get(tableKey(insert.target)), provider);
  assert.deepEqual(refs.slice(refStart), ['draft']);
  assert.deepEqual(loads.slice(loadStart), [{
    namespace: ['reporting', 'events'],
    name: 'branch_draft',
  }]);
});

test('reports missing catalog branch fallbacks and invalid branch providers', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const bindings = new Map([['lake', {
    catalog: catalog({
      async loadTable() {
        throw missing;
      },
    }),
    namespace: ['reporting'],
    name: 'lake',
  }]]);
  const missingBase = parseSql(
    'SELECT * FROM lake.reporting.events.branch_draft',
  );
  await assert.rejects(
    resolveTables(new Map(), bindings, missingBase),
    (error) => error === missing,
  );

  const denied = Object.assign(new Error('Access denied'), { status: 403 });
  const fallbackFailureBindings = new Map([['lake', {
    catalog: catalog({
      async loadTable(id) {
        if (id.name === 'branch_draft') {
          throw missing;
        }
        throw denied;
      },
    }),
    namespace: ['reporting'],
    name: 'lake',
  }]]);
  await assert.rejects(
    resolveTables(
      new Map(),
      fallbackFailureBindings,
      parseSql('SELECT * FROM lake.reporting.events.branch_draft'),
    ),
    (error) => error === denied,
  );

  const snapshotSelection = parseSql(
    'SELECT * FROM lake.reporting.events.branch_draft FOR VERSION AS OF 1',
  );
  await assert.rejects(
    resolveTables(new Map(), bindings, snapshotSelection),
    {
      sqlCode: 'SYNTAX_ERROR',
      message: 'Use either a branch suffix or an explicit snapshot clause',
    },
  );

  const regular = memorySource([{ name: 'id', type: 'integer' }], [[1]]);
  await assert.rejects(
    resolveTables(
      new Map([[registeredTableKey('lake.reporting.events'), regular]]),
      bindings,
      parseSql('SELECT * FROM lake.reporting.events.branch_draft'),
    ),
    {
      sqlCode: 'INVALID_OPERATION',
      message: 'Branch selection requires an Iceberg table: ' +
        'lake.reporting.events.branch_draft',
    },
  );
});

test('drops catalog tables and handles requested missing tables', async () => {
  const calls: unknown[][] = [];
  const controller = new AbortController();
  const db = new SqlSession().attachCatalog('lake', catalog({
    async dropTable(id, options) {
      calls.push([id, options]);
      return true;
    },
  }));

  assert.deepEqual(await db.execute(
    'DROP TABLE lake.reporting.events PURGE',
    { signal: controller.signal },
  ), {
    kind: 'ddl',
    command: 'drop-table',
    status: 'applied',
  });
  const call = calls[0];
  assert(call);
  const [id, options] = call;
  assert.deepEqual(id, { namespace: ['reporting'], name: 'events' });
  assert(options !== null && typeof options === 'object');
  assert('purge' in options);
  assert.equal(options.purge, true);
  assert('signal' in options);
  assert(options.signal instanceof AbortSignal);
  assert.equal(options.signal.aborted, false);

  const absent = new SqlSession().attachCatalog('lake', catalog({
    dropTable: () => false,
  }));
  assert.deepEqual(await absent.execute(
    'DROP TABLE IF EXISTS lake.reporting.events',
  ), { kind: 'ddl', command: 'drop-table', status: 'skipped' });
  await assert.rejects(
    absent.execute('DROP TABLE lake.reporting.events'),
    {
      sqlCode: 'CATALOG_NOT_FOUND',
      message: 'No such table reporting.events',
    },
  );

  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const failedLookup = new SqlSession().attachCatalog('lake', catalog({
    async dropTable() {
      throw missing;
    },
  }));
  assert.deepEqual(await failedLookup.execute(
    'DROP TABLE IF EXISTS lake.reporting.events',
  ), { kind: 'ddl', command: 'drop-table', status: 'skipped' });
});

test('falls back from missing catalog metadata tables to their parent table', async () => {
  const missing = Object.assign(new Error('Table not found'), { status: 404 });
  const loads: string[] = [];
  const table: SqlCatalogTable = {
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
  const table: SqlCatalogTable = {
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

test('reports unsupported catalog DDL operations', async () => {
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
  await assert.rejects(
    db.execute('DROP TABLE lake.events'),
    {
      sqlCode: 'UNSUPPORTED_FEATURE',
      message: 'The catalog does not support DROP TABLE',
    },
  );
});
