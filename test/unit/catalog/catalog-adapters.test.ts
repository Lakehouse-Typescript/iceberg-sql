import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  catalogError,
  icebergLocalCatalog,
} from '../../../src/iceberg/catalog/catalog.ts';
import type {
  SqlCatalogView,
  IcebergLocalCatalog,
  SqlTableIdentifier,
  SqlViewDefinition,
} from '../../../src/iceberg/catalog/catalog.ts';
import type {
  SqlTableDefinition,
} from '../../../src/iceberg/catalog/catalog-definition.ts';
import {
  createOrReplaceTableAs,
  tableAs,
} from '../../../src/iceberg/catalog/catalog-rest-create-table.ts';

const identifier: SqlTableIdentifier = { namespace: ['lake'], name: 'events' };
const definition: SqlTableDefinition = {
  schema: { type: 'struct', 'schema-id': 0, fields: [] },
  properties: { 'format-version': '4', owner: 'analytics' },
};

async function* inputRows() {
  yield { id: 1 };
}

test('adapts local namespace, table, and transaction operations', async () => {
  const calls: unknown[][] = [];
  const local: IcebergLocalCatalog = {
    listNamespaces(parent, options) {
      calls.push(['namespaces', parent, options]);
      return [];
    },
    listTables(namespace, options) {
      calls.push(['tables', namespace, options]);
      return [];
    },
    async loadTable(id, options) {
      calls.push(['load', id, options]);
      return {
        schema: { fields: [] },
        async *scanColumns() {},
      };
    },
    createNamespace(namespace, properties, options) {
      calls.push(['create-namespace', namespace, properties, options]);
    },
    async createTable(id, schema, options) {
      calls.push(['create', id, schema, options]);
      return { metadataLocation: 'table.metadata.json' };
    },
    async createTransaction(id, schema, work, optionsDefinition, options) {
      calls.push(['create-tx', id, schema, optionsDefinition, options]);
      await work({
        table: {
          async append(rows, appendOptions) {
            calls.push(['append', await Array.fromAsync(rows), appendOptions]);
          },
        },
      });
      return {};
    },
    async createOrReplaceTransaction(
      id,
      schema,
      work,
      optionsDefinition,
      options,
    ) {
      calls.push(['replace-tx', id, schema, optionsDefinition, options]);
      await work({
        table: {
          async append(rows, appendOptions) {
            calls.push([
              'replace-append', await Array.fromAsync(rows), appendOptions,
            ]);
          },
        },
      });
      return {};
    },
  };
  const signal = new AbortController().signal;
  const catalog = icebergLocalCatalog(local);
  catalog.listNamespaces(['lake'], { signal });
  catalog.listTables(['lake'], { signal });
  await catalog.loadTable(identifier, { signal });
  catalog.createNamespace?.(['lake', 'new'], { signal });
  const createTable = catalog.createTable;
  assert(createTable);
  assert.throws(() => createTable(identifier, {
    ...definition,
    properties: { 'format-version': '9' },
  }, { signal }), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Invalid Iceberg format version: 9',
  });
  await catalog.createTable?.(identifier, definition, { signal });
  await catalog.createTableAs?.(
    identifier, definition, inputRows(), { signal },
  );
  await catalog.createOrReplaceTableAs?.(
    identifier,
    definition,
    inputRows(),
    { signal },
  );

  assert.deepEqual(calls[0], ['namespaces', ['lake'], { signal }]);
  assert.deepEqual(calls[1], ['tables', ['lake'], { signal }]);
  assert.deepEqual(calls[3], [
    'create-namespace', ['lake', 'new'], undefined, { signal },
  ]);
  assert.deepEqual(calls[4], [
    'create', identifier, definition.schema,
    {
      properties: { owner: 'analytics' },
      formatVersion: 4,
      signal,
    },
  ]);
  assert.equal(calls[5]?.[0], 'create-tx');
  assert.equal(calls[6]?.[0], 'append');
  assert.equal(calls[7]?.[0], 'replace-tx');
  assert.equal(calls[8]?.[0], 'replace-append');
  assert.deepEqual(catalog.listTables(['lake']), []);
});

test('adapts streaming namespace and table listings', async () => {
  const calls: unknown[][] = [];
  const local: IcebergLocalCatalog = {
    listNamespaces: () => [['fallback']],
    listTables: () => [],
    async loadTable() {
      return { schema: { fields: [] }, async *scanColumns() {} };
    },
    async createTable() {
      return {};
    },
    async *iterateNamespaces(
      parent,
      options,
    ) {
      calls.push(['namespaces', parent, options]);
      yield ['lake', 'events'];
    },
    async *iterateTables(namespace, options) {
      calls.push(['tables', namespace, options]);
      yield identifier;
    },
  };
  const catalog = icebergLocalCatalog(local);
  const signal = new AbortController().signal;
  const namespaces = await catalog.listNamespaces(['lake'], { signal });
  const tables = await catalog.listTables(['lake'], { signal });

  assert.deepEqual(await Array.fromAsync(namespaces), [['lake', 'events']]);
  assert.deepEqual(await Array.fromAsync(tables), [identifier]);
  assert.deepEqual(await Array.fromAsync(catalog.iterateNamespaces?.(['lake'], {
    signal,
  }) ?? []), [['lake', 'events']]);
  assert.deepEqual(await Array.fromAsync(catalog.iterateTables?.(['lake'], {
    signal,
  }) ?? []), [identifier]);
  assert.deepEqual(calls, [
    ['namespaces', ['lake'], { signal }],
    ['tables', ['lake'], { signal }],
    ['namespaces', ['lake'], { signal }],
    ['tables', ['lake'], { signal }],
  ]);
});

test('adapts local table drops with purge and cancellation', async () => {
  const calls: unknown[][] = [];
  const local: IcebergLocalCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return { schema: { fields: [] }, async *scanColumns() {} };
    },
    async createTable() {
      return {};
    },
    async dropTable(id, options) {
      calls.push([id, options]);
      abortDrop?.abort(reason);
      return true;
    },
  };
  const adapter = icebergLocalCatalog(local);
  const drop = adapter.dropTable;
  assert(drop);
  let abortDrop: AbortController | undefined;
  const reason = new Error('cancelled while dropping table');

  assert.equal(await drop(identifier), true);
  const signal = new AbortController().signal;
  assert.equal(await drop(identifier, { purge: true, signal }), true);
  assert.deepEqual(calls, [
    [identifier, { purge: false, signal: undefined }],
    [identifier, { purge: true, signal }],
  ]);

  abortDrop = new AbortController();
  await assert.rejects(
    async () => await drop(identifier, { signal: abortDrop?.signal }),
    (error: unknown) => error === reason,
  );
  const alreadyAborted = new AbortController();
  alreadyAborted.abort(reason);
  await assert.rejects(
    async () => await drop(identifier, { signal: alreadyAborted.signal }),
    (error: unknown) => error === reason,
  );
  assert.equal(calls.length, 3);
});

test('adapts local view operations and preserves cancellation', async () => {
  const view: SqlCatalogView = {
    metadata: {
      'view-uuid': 'view-uuid',
      'format-version': 1,
      location: 'warehouse/views/daily',
      schemas: [{
        type: 'struct',
        'schema-id': 0,
        fields: [{ id: 1, name: 'id', type: 'int' }],
      }],
      'current-version-id': 1,
      versions: [{
        'version-id': 1,
        'schema-id': 0,
        representations: [{
          type: 'sql', dialect: 'iceberg-sql', sql: 'SELECT 1 AS id',
        }],
        'default-namespace': ['lake'],
      }],
    },
    metadataLocation: 'warehouse/views/daily/metadata/v1.json',
  };
  const definition: SqlViewDefinition = {
    schema: {
      type: 'struct',
      'schema-id': 0,
      fields: [{ id: 1, name: 'id', type: 'int', required: true }],
    },
    representations: [{
      type: 'sql', dialect: 'iceberg-sql', sql: 'SELECT 1 AS id',
    }],
  };
  const calls: unknown[][] = [];
  const local: IcebergLocalCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return { schema: { fields: [] }, async *scanColumns() {} };
    },
    async createTable() {
      return {};
    },
    async loadView(id, options) {
      calls.push(['load-view', id, options]);
      return view;
    },
    async createView(id, created, options) {
      calls.push(['create-view', id, created, options]);
      return view;
    },
  };
  const adapter = icebergLocalCatalog(local);
  const loadView = adapter.loadView;
  const createView = adapter.createView;
  assert(loadView && createView);
  const signal = new AbortController().signal;

  assert.equal(await loadView(identifier, { signal }), view);
  assert.equal(await createView(identifier, definition, { signal }), view);
  assert.deepEqual(calls.map(([operation]) => operation), [
    'load-view', 'create-view',
  ]);
  assert.deepEqual(calls[0]?.[2], { signal });
  assert.deepEqual(calls[1]?.[3], { signal });

  const controller = new AbortController();
  const reason = new Error('cancelled while loading view');
  const aborting = icebergLocalCatalog({
    ...local,
    async loadView() {
      controller.abort(reason);
      return view;
    },
  });
  const abortingLoad = aborting.loadView;
  assert(abortingLoad);
  await assert.rejects(
    abortingLoad(identifier, { signal: controller.signal }),
    (error: unknown) => error === reason,
  );
});

test('maps catalog conflict and missing errors while preserving cancellation', () => {
  assert.equal(catalogError({ status: 409 }, 'exists'), true);
  assert.equal(catalogError({ status: 404 }, 'missing'), true);
  assert.equal(
    catalogError({ code: 'CATALOG_ALREADY_EXISTS' }, 'exists'),
    true,
  );
  assert.equal(catalogError({ code: 'CATALOG_NOT_FOUND' }, 'missing'), true);
  assert.equal(
    catalogError({ icebergCode: 'CATALOG_NOT_FOUND' }, 'missing'),
    true,
  );
  assert.equal(
    catalogError({ icebergCode: 'OTHER', status: 404 }, 'missing'),
    false,
  );
  assert.equal(catalogError({ code: 'OTHER', status: 404 }, 'missing'), true);
  assert.equal(catalogError(null, 'exists'), false);
  const reason = new Error('cancelled');
  const controller = new AbortController();
  controller.abort(reason);
  assert.equal(catalogError(reason, 'missing', controller.signal), false);
  const hostile = Object.defineProperty({}, 'status', {
    get() {
      throw new Error('unreadable status');
    },
  });
  assert.equal(catalogError(hostile, 'missing'), false);
});

test('adapts direct and transactional REST table creation methods', async () => {
  const calls: unknown[][] = [];
  const directCreate = tableAs({
    async createTableAs(id, tableDefinition, rows, options) {
      calls.push([
        'direct-create', id, tableDefinition,
        await Array.fromAsync(rows), options,
      ]);
      return {};
    },
  });
  await directCreate?.(
    identifier, definition, inputRows(), { signal: undefined },
  );

  const transactionCreate = tableAs({
    async createTransaction(id, tableDefinition, work, options) {
      calls.push(['create-transaction', id, tableDefinition, options]);
      await work({
        async append(rows, appendOptions) {
          calls.push(['append', await Array.fromAsync(rows), appendOptions]);
        },
      });
      return {};
    },
  });
  await transactionCreate?.(identifier, definition, inputRows());

  const directReplace = createOrReplaceTableAs({
    async createOrReplaceTableAs(id, tableDefinition, rows, options) {
      calls.push([
        'direct-replace', id, tableDefinition,
        await Array.fromAsync(rows), options,
      ]);
      return {};
    },
  });
  await directReplace?.(identifier, definition, inputRows());

  const transactionReplace = createOrReplaceTableAs({
    async createOrReplaceTransaction(id, tableDefinition, work, options) {
      calls.push(['replace-transaction', id, tableDefinition, options]);
      await work({
        async append(rows, appendOptions) {
          calls.push([
            'replace-append', await Array.fromAsync(rows), appendOptions,
          ]);
        },
      });
      return {};
    },
  });
  await transactionReplace?.(identifier, definition, inputRows());

  assert.equal(tableAs({}), undefined);
  assert.equal(createOrReplaceTableAs({}), undefined);
  assert.equal(calls[0]?.[0], 'direct-create');
  assert.equal(calls[1]?.[0], 'create-transaction');
  assert.equal(calls[2]?.[0], 'append');
  assert.equal(calls[3]?.[0], 'direct-replace');
  assert.equal(calls[4]?.[0], 'replace-transaction');
  assert.equal(calls[5]?.[0], 'replace-append');
});
