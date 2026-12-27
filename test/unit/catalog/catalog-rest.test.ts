import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  icebergSource,
  icebergRestCatalog,
  SqlSession,
} from '../../../src/index.ts';
import type {
  IcebergRestCatalog,
  SqlOperationOptions,
  SqlTableIdentifier,
} from '../../../src/index.ts';
import type {
  SqlCatalogView,
  SqlCatalogTable,
  SqlTableDefinition,
  SqlViewDefinition,
} from '../../../src/iceberg/catalog/catalog.ts';
import type {
  IcebergScanOptions,
  IcebergRangeScanOptions,
} from '../../../src/table-source/source.ts';
import type {
  IcebergPartitionField,
} from '../../../src/iceberg/table-metadata.ts';
import type { SqlSchemaEdit } from
  '../../../src/iceberg/write/table-command.ts';
import type {
  IcebergRow,
} from '../../../src/iceberg/write/writable-table-source.ts';

function table(
  name: string,
  snapshot: bigint,
  scans: (number | bigint | undefined)[],
  counts: (number | bigint | undefined)[],
): SqlCatalogTable {
  const schema = {
    'schema-id': 0,
    fields: [{ id: 1, name, type: 'long' }],
  };
  return {
    schema,
    metadata: {
      'current-schema-id': 0,
      'current-snapshot-id': snapshot,
      schema,
      schemas: [schema],
      snapshots: [{ 'snapshot-id': snapshot, 'schema-id': 0 }],
    },
    async *scanColumns(settings: IcebergScanOptions) {
      scans.push(settings.snapshotId);
      const column = settings.columns[0] ?? name;
      yield {
        rowCount: 1,
        columns: {
          [column]: [settings.snapshotId ?? snapshot],
        },
      };
    },
    async countRows(settings) {
      counts.push(settings?.snapshotId);
      return BigInt(settings?.snapshotId ?? snapshot);
    },
  };
}

async function* emptyRows(): AsyncGenerator<IcebergRow, void, unknown> {}

const id: SqlTableIdentifier = { namespace: ['default'], name: 'items' };

type WritableCatalogTable = SqlCatalogTable & {
  readonly supportsUnmatchedNullMergeKeys?: boolean | undefined;
  readonly supportsEqualSignedZeroMergeKeys?: boolean | undefined;
  append(
    rows: AsyncIterable<IcebergRow, unknown, unknown>,
    options?: SqlOperationOptions,
  ): Promise<WritableCatalogTable>;
  updatePartitionSpec?(
    fields: readonly IcebergPartitionField[],
    options?: SqlOperationOptions,
  ): Promise<WritableCatalogTable>;
};

function hasAppend(table: SqlCatalogTable): table is WritableCatalogTable {
  return 'append' in table && typeof table.append === 'function';
}

type CatalogTableWithCapabilities = SqlCatalogTable & {
  readonly supportsBranchWrites: boolean;
  readonly supportsUnmatchedNullMergeKeys: boolean;
  readonly supportsEqualSignedZeroMergeKeys?: boolean | undefined;
};

function hasCapabilities(
  table: SqlCatalogTable,
): table is CatalogTableWithCapabilities {
  return 'supportsBranchWrites' in table &&
    typeof table.supportsBranchWrites === 'boolean' &&
    'supportsUnmatchedNullMergeKeys' in table &&
    typeof table.supportsUnmatchedNullMergeKeys === 'boolean';
}

function hasMethod(value: object, name: string): boolean {
  return typeof Object.getOwnPropertyDescriptor(value, name)?.value ===
    'function';
}

test('pins REST reads to the metadata returned by a write', async () => {
  const scanSnapshots: (number | bigint | undefined)[] = [];
  const countSnapshots: (number | bigint | undefined)[] = [];
  const rangeSettings: IcebergRangeScanOptions[] = [];
  const partitionUpdates: (SqlOperationOptions & {
    expectedSpecId?: number;
  })[] = [];
  const creationCalls: unknown[][] = [];
  const tableListings: unknown[][] = [];
  const before = table('before', 9n, scanSnapshots, countSnapshots);
  const latest = table('latest', 11n, scanSnapshots, countSnapshots);
  const publishedSchema = {
    'schema-id': 1,
    fields: [{ id: 1, name: 'published', type: 'long' }],
  };
  const publishedMetadata = {
    'current-schema-id': 1,
    'current-snapshot-id': 10n,
    'default-spec-id': 3,
    schema: publishedSchema,
    schemas: [publishedSchema],
    snapshots: [{ 'snapshot-id': 10n, 'schema-id': 1 }],
  };
  const writeMethod = async () => ({ metadata: publishedMetadata });
  let loads = 0;
  const catalog: IcebergRestCatalog = {
    supportsUnmatchedNullMergeKeys: true,
    supportsEqualSignedZeroMergeKeys: true,
    async *listNamespaces() {
      yield ['default'];
    },
    listTables(namespace, options) {
      tableListings.push([namespace, options]);
      return [{ namespace: ['default'], name: 'items' }];
    },
    createNamespace(namespace, properties, options) {
      creationCalls.push([namespace, properties, options]);
    },
    async createTable(tableId, schema, options) {
      creationCalls.push([tableId, schema, options]);
      return { metadata: publishedMetadata };
    },
    createTableAs: writeMethod,
    createOrReplaceTableAs: writeMethod,
    async loadTable() {
      return loads++ === 0 ? before : latest;
    },
    append: writeMethod,
    replacePartitions: writeMethod,
    deleteWhere: writeMethod,
    deletePositions: writeMethod,
    updateWhere: writeMethod,
    mergeInto: writeMethod,
    updateSchema: writeMethod,
    updateProperties: writeMethod,
    updateConstraints: writeMethod,
    validateConstraints: writeMethod,
    upgrade: writeMethod,
    async updatePartitionSpec(_id, _fields, options) {
      partitionUpdates.push(options ?? {});
      return { metadata: publishedMetadata };
    },
    createRef: writeMethod,
    fastForwardBranch: writeMethod,
    rollback: writeMethod,
    rollbackToTime: writeMethod,
    compact: writeMethod,
    rewriteManifests: writeMethod,
    expireSnapshots: writeMethod,
    async removeOrphanFiles() {
      return {
        metadataLocation: 'metadata-v1',
        candidates: [],
        deleted: [],
        skipped: [],
      };
    },
    async *scanAppends(_id, options) {
      rangeSettings.push(options);
      yield { path: 'append.parquet' };
    },
    async *scanChanges(_id, options) {
      rangeSettings.push(options);
      yield {
        row: { value: 10n },
        type: 'INSERT',
        snapshotId: 10n,
        ordinal: 0,
      };
    },
  };
  const rest = icebergRestCatalog(catalog);
  assert.deepEqual(await Array.fromAsync(await rest.listNamespaces([])), [
    ['default'],
  ]);
  const signal = new AbortController().signal;
  assert.deepEqual(
    await Array.fromAsync(await rest.listTables(['default'], { signal })),
    [{ namespace: ['default'], name: 'items' }],
  );
  assert.deepEqual(tableListings, [[['default'], { signal }]]);
  await rest.createNamespace?.(['default', 'analytics'], { signal });
  await rest.createTable?.(
    id,
    { schema: { type: 'struct', 'schema-id': 0, fields: [] } },
    { signal },
  );
  const definition: SqlTableDefinition = {
    schema: { type: 'struct', 'schema-id': 0, fields: [] },
  };
  await rest.createTableAs?.(id, definition, emptyRows(), { signal });
  await rest.createOrReplaceTableAs?.(id, definition, emptyRows(), { signal });
  const constrainedDefinition: SqlTableDefinition = {
    ...definition,
    constraints: [{
      name: 'items_key',
      type: 'unique',
      'field-ids': [1],
      enforced: true,
    }],
  };
  const createTableAs = rest.createTableAs;
  assert(createTableAs);
  await assert.rejects(
    async () =>
      createTableAs(id, constrainedDefinition, emptyRows(), { signal }),
    { sqlCode: 'UNSUPPORTED_FEATURE' },
  );
  const createOrReplaceTableAs = rest.createOrReplaceTableAs;
  assert(createOrReplaceTableAs);
  await assert.rejects(
    async () =>
      createOrReplaceTableAs(
        id,
        constrainedDefinition,
        emptyRows(),
        { signal },
      ),
    { sqlCode: 'UNSUPPORTED_FEATURE' },
  );
  assert.deepEqual(creationCalls, [
    [['default', 'analytics'], undefined, { signal }],
    [id, { type: 'struct', 'schema-id': 0, fields: [] }, { signal }],
  ]);
  const loaded = await rest.loadTable(id);
  assert(hasAppend(loaded));
  await loaded.updatePartitionSpec?.([], { signal });
  const published = await loaded.append(emptyRows());

  assert.equal(published.schema.fields[0]?.name, 'published');
  assert.equal(published.supportsUnmatchedNullMergeKeys, true);
  assert.equal(published.supportsEqualSignedZeroMergeKeys, true);
  for (const method of [
    'replacePartitions',
    'deleteWhere',
    'deletePositions',
    'updateWhere',
    'mergeInto',
    'updateSchema',
    'updateProperties',
    'updateConstraints',
    'validateConstraints',
    'upgrade',
    'createRef',
    'fastForwardBranch',
    'rollback',
    'rollbackToTime',
    'compact',
    'rewriteManifests',
    'expireSnapshots',
    'removeOrphanFiles',
  ]) {
    assert.equal(hasMethod(published, method), true);
  }
  const batches = await Array.fromAsync(
    published.scanColumns({ columns: ['published'] }),
  );
  assert.equal(batches[0]?.columns.published?.[0], 10n);
  assert.deepEqual(scanSnapshots, [10n]);

  assert.equal(await published.countRows?.(), 10n);
  assert.deepEqual(countSnapshots, [10n]);

  await Array.fromAsync(
    published.scanColumns({ columns: ['published'], snapshotId: 8n }),
  );
  assert.equal(await published.countRows?.({ snapshotId: 8n }), 8n);
  assert.deepEqual(scanSnapshots, [10n, 8n]);
  assert.deepEqual(countSnapshots, [10n, 8n]);

  const range = {
    fromSnapshotExclusive: 9n,
    toSnapshot: 10n,
    columns: ['published'],
  };
  assert.deepEqual(
    await Array.fromAsync(published.scanAppends?.(range) ?? []),
    [{ path: 'append.parquet' }],
  );
  assert.deepEqual(
    await Array.fromAsync(published.scanChanges?.(range) ?? []),
    [{
      row: { value: 10n },
      type: 'INSERT',
      snapshotId: 10n,
      ordinal: 0,
    }],
  );
  await published.updatePartitionSpec?.([], { signal });
  assert.deepEqual(rangeSettings, [range, range]);
  assert.deepEqual(partitionUpdates, [
    { signal, expectedSpecId: 0 },
    { signal, expectedSpecId: 3 },
  ]);
});

test('adapts REST table creation through transaction methods', async () => {
  const calls: unknown[][] = [];
  const catalog: IcebergRestCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return { schema: { fields: [] }, async *scanColumns() {} };
    },
    async createTransaction(tableId, definition, work, options) {
      calls.push(['create', tableId, definition, options]);
      await work({
        async append(rows, appendOptions) {
          calls.push([
            'create-append', await Array.fromAsync(rows), appendOptions,
          ]);
        },
      });
      return { metadataLocation: 'created.metadata.json' };
    },
    async createOrReplaceTransaction(tableId, definition, work, options) {
      calls.push(['replace', tableId, definition, options]);
      await work({
        async append(rows, appendOptions) {
          calls.push([
            'replace-append', await Array.fromAsync(rows), appendOptions,
          ]);
        },
      });
      return { metadataLocation: 'replaced.metadata.json' };
    },
  };
  const rest = icebergRestCatalog(catalog);
  const createTableAs = rest.createTableAs;
  const createOrReplaceTableAs = rest.createOrReplaceTableAs;
  assert(createTableAs && createOrReplaceTableAs);
  const definition: SqlTableDefinition = {
    schema: { type: 'struct', 'schema-id': 0, fields: [] },
    properties: { owner: 'analytics' },
  };
  const signal = new AbortController().signal;

  const created = await createTableAs(
    id, definition, emptyRows(), { signal },
  );
  assert.deepEqual(created, {
    metadataLocation: 'created.metadata.json',
  });
  assert.deepEqual(await createOrReplaceTableAs(
    id, definition, emptyRows(), { signal },
  ), { metadataLocation: 'replaced.metadata.json' });
  assert.deepEqual(calls, [
    ['create', id, definition, { signal }],
    ['create-append', [], { signal }],
    ['replace', id, definition, { signal }],
    ['replace-append', [], { signal }],
  ]);
});

test('rejects REST writes that return invalid table metadata', async () => {
  const invalidResults: unknown[] = [null, 'not table metadata'];
  const catalog: IcebergRestCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return { schema: { fields: [] }, async *scanColumns() {} };
    },
    async append() {
      return { metadataLocation: 'valid.metadata.json' };
    },
  };
  assert.equal(Reflect.set(
    catalog,
    'append',
    async () => invalidResults.shift(),
  ), true);
  const loaded = await icebergRestCatalog(catalog).loadTable(id);
  assert(hasAppend(loaded));

  for (const _invalidResult of invalidResults.slice()) {
    await assert.rejects(loaded.append(emptyRows()), {
      sqlCode: 'INVALID_RESPONSE',
      message: 'REST write did not return table metadata',
    });
  }
});

test('prefers writable table handles and uses each committed handle', async () => {
  const scans: (number | bigint | undefined)[] = [];
  const counts: (number | bigint | undefined)[] = [];
  let directWrites = 0;
  let catalogWrites = 0;
  const handle = {
    supportsEqualSignedZeroMergeKeys: false,
    ...table('committed', 10n, scans, counts),
    async append(rows: AsyncIterable<IcebergRow, unknown, unknown>) {
      directWrites++;
      await Array.fromAsync(rows);
      return this;
    },
    async mergeInto() {
      return this;
    },
  };
  const catalog: IcebergRestCatalog = {
    supportsEqualSignedZeroMergeKeys: true,
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return handle;
    },
    async append() {
      catalogWrites++;
      return { metadata: { 'current-snapshot-id': 11n } };
    },
  };
  const loaded = await icebergRestCatalog(catalog).loadTable(id);
  assert(hasAppend(loaded));
  assert(hasCapabilities(loaded));
  assert.equal(loaded.supportsBranchWrites, true);
  assert.equal(loaded.supportsUnmatchedNullMergeKeys, true);
  assert.equal(loaded.supportsEqualSignedZeroMergeKeys, false);

  const committed = await loaded.append(emptyRows());
  assert.equal(directWrites, 1);
  assert.equal(catalogWrites, 0);
  assert.equal(committed.schema.fields[0]?.name, 'committed');
  const rows = await Array.fromAsync(
    committed.scanColumns({ columns: ['committed'] }),
  );
  assert.equal(rows[0]?.columns.committed?.[0], 10n);
});

test('adapts optional REST view and drop operations with cancellation', async () => {
  const view: SqlCatalogView = {
    metadataLocation: 'view.metadata.json',
    metadata: {
      'view-uuid': 'view-id',
      'format-version': 1,
      location: 'view',
      schemas: [{ type: 'struct', 'schema-id': 0, fields: [] }],
      'current-version-id': 1,
      versions: [{
        'version-id': 1,
        'schema-id': 0,
        representations: [{
          type: 'sql', dialect: 'iceberg-sql', sql: 'SELECT 1',
        }],
        'default-namespace': [],
      }],
    },
  };
  const definition: SqlViewDefinition = {
    schema: { type: 'struct', 'schema-id': 0, fields: [] },
    representations: [{
      type: 'sql', dialect: 'iceberg-sql', sql: 'SELECT 1',
    }],
  };
  const calls: string[] = [];
  const reason = new Error('cancelled REST catalog operation');
  let abortNext: AbortController | undefined;
  const maybeAbort = () => {
    abortNext?.abort(reason);
    abortNext = undefined;
  };
  const catalog: IcebergRestCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return { schema: { fields: [] }, async *scanColumns() {} };
    },
    async dropTable() {
      calls.push('drop');
      maybeAbort();
      return true;
    },
    async loadView() {
      calls.push('load-view');
      maybeAbort();
      return view;
    },
    async createView() {
      calls.push('create-view');
      maybeAbort();
      return view;
    },
  };
  const rest = icebergRestCatalog(catalog);
  const drop = rest.dropTable;
  const loadView = rest.loadView;
  const createView = rest.createView;
  assert(drop && loadView && createView);

  assert.equal(await drop(id), true);
  assert.equal(await loadView(id), view);
  assert.equal(await createView(id, definition), view);
  const signal = new AbortController().signal;
  assert.equal(await loadView(id, { signal }), view);
  assert.deepEqual(calls, ['drop', 'load-view', 'create-view', 'load-view']);

  const operations: readonly (
    (options: SqlOperationOptions) => Promise<unknown>
  )[] = [
    async (options) => await drop(id, options),
    async (options) => await loadView(id, options),
    async (options) => await createView(id, definition, options),
  ];
  for (const operation of operations) {
    const controller = new AbortController();
    abortNext = controller;
    await assert.rejects(
      async () => await operation({ signal: controller.signal }),
      (error: unknown) => error === reason,
    );
  }
});

test('uses the published schema while pinning a post-schema-write snapshot', async () => {
  const oldSchema = {
    'schema-id': 0,
    fields: [{ id: 1, name: 'value', type: 'long' }],
  };
  const currentSchema = {
    'schema-id': 1,
    fields: [{ id: 2, name: 'value', type: 'long' }],
  };
  const publishedMetadata = {
    'current-schema-id': 1,
    'current-snapshot-id': 10n,
    schema: currentSchema,
    schemas: [oldSchema, currentSchema],
    snapshots: [{ 'snapshot-id': 10n, 'schema-id': 0 }],
  };
  const scanOptions: IcebergScanOptions[] = [];
  const selections: IcebergScanOptions[] = [];
  const latest: SqlCatalogTable = {
    schema: currentSchema,
    metadata: publishedMetadata,
    async *scanColumns(settings) {
      scanOptions.push(settings);
      selections.push(settings);
      const fields = settings.useSnapshotSchema === false
        ? currentSchema.fields
        : oldSchema.fields;
      yield {
        rowCount: 1,
        columns: Object.fromEntries(settings.columns.map((name) => {
          const field = fields.find((candidate) => candidate.name === name);
          return [name, field?.id === 1 ? [42n] : [null]];
        })),
      };
    },
    async countRows(settings) {
      selections.push({ columns: [], ...settings });
      return 1n;
    },
    async runLocalColumnPartitions<T>(settings: IcebergScanOptions) {
      selections.push(settings);
      return [] satisfies readonly T[];
    },
  };
  const original: SqlCatalogTable = {
    schema: oldSchema,
    metadata: {
      ...publishedMetadata,
      'current-schema-id': 0,
      schema: oldSchema,
      schemas: [oldSchema],
    },
    async *scanColumns(settings) {
      yield {
        rowCount: 1,
        columns: Object.fromEntries(
          settings.columns.map((name) => [name, [42n]]),
        ),
      };
    },
    async countRows() {
      return 1n;
    },
    async runLocalColumnPartitions<T>() {
      return [] satisfies readonly T[];
    },
  };
  let loads = 0;
  const catalog: IcebergRestCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return loads++ === 0 ? original : latest;
    },
    async updateSchema() {
      return { metadata: publishedMetadata };
    },
  };
  const loaded = await icebergRestCatalog(catalog).loadTable(id);
  function hasSchemaUpdate(
    table: SqlCatalogTable,
  ): table is SqlCatalogTable & {
    updateSchema(edit: SqlSchemaEdit, options?: SqlOperationOptions):
      Promise<SqlCatalogTable>;
  } {
    return 'updateSchema' in table && typeof table.updateSchema === 'function';
  }
  assert(hasSchemaUpdate(loaded));
  const published = await loaded.updateSchema(() => {});
  const session = new SqlSession()
    .register('items', icebergSource(published));

  assert.deepEqual(
    (await session.query('SELECT value FROM items')).rows,
    [[null]],
  );
  assert.deepEqual(
    scanOptions.map(({ snapshotId, useSnapshotSchema }) => [
      snapshotId,
      useSnapshotSchema,
    ]),
    [[10n, false]],
  );
  assert.equal(await published.countRows?.(), 1n);
  await published.runLocalColumnPartitions?.(
    { columns: ['value'] },
    new URL('file:///partition-program.js'),
    'input',
  );
  assert.deepEqual(
    selections.map(({ snapshotId, useSnapshotSchema }) => [
      snapshotId,
      useSnapshotSchema,
    ]),
    [[10n, false], [10n, false], [10n, false]],
  );
  assert.equal(original.schema.fields[0]?.id, 1);
});

test('preserves exact predicates and local partition scans through REST wrapping', async () => {
  const scanOptions: IcebergScanOptions[] = [];
  const original: SqlCatalogTable = {
    ...table('items', 9n, [], []),
    exactColumnPredicates: true,
    async runLocalColumnPartitions<T>(
      options: IcebergScanOptions,
    ): Promise<readonly T[] | undefined> {
      scanOptions.push(options);
      return [];
    },
  };
  const catalog: IcebergRestCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return original;
    },
  };
  const wrapped = await icebergRestCatalog(catalog).loadTable(id);
  assert.equal(wrapped.exactColumnPredicates, true);
  assert.deepEqual(
    await wrapped.runLocalColumnPartitions?.<bigint>(
      { columns: ['id'], snapshotId: 5n },
      new URL('file:///partition-program.js'), 'input',
    ),
    [],
  );
  assert.deepEqual(
    scanOptions.map(({ columns, snapshotId }) => [columns, snapshotId]),
    [[['id'], 5n]],
  );
});

test('keeps published empty-table reads empty after a later write', async () => {
  const scanSnapshots: (number | bigint | undefined)[] = [];
  const countSnapshots: (number | bigint | undefined)[] = [];
  const partitionCalls: IcebergScanOptions[] = [];
  const before: SqlCatalogTable = {
    ...table('before', 9n, scanSnapshots, countSnapshots),
    async runLocalColumnPartitions<T>(settings: IcebergScanOptions) {
      partitionCalls.push(settings);
      return [] satisfies readonly T[];
    },
  };
  const latest = table('latest', 11n, scanSnapshots, countSnapshots);
  const publishedSchema = {
    'schema-id': 1,
    fields: [{ id: 1, name: 'empty', type: 'long' }],
  };
  let loads = 0;
  const catalog: IcebergRestCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return loads++ === 0 ? before : latest;
    },
    async append() {
      return {
        metadata: {
          'current-schema-id': 1,
          'current-snapshot-id': -1n,
          schema: publishedSchema,
          schemas: [publishedSchema],
          snapshots: [],
        },
      };
    },
  };
  const loaded = await icebergRestCatalog(catalog).loadTable(id);
  assert(hasAppend(loaded));
  const published = await loaded.append(emptyRows());

  assert.deepEqual(
    await Array.fromAsync(published.scanColumns({ columns: ['empty'] })),
    [],
  );
  assert.equal(await published.countRows?.(), 0n);
  assert.deepEqual(
    await published.runLocalColumnPartitions?.(
      { columns: ['empty'] },
      new URL('file:///partition-program.js'),
      'input',
    ),
    [],
  );
  assert.deepEqual(partitionCalls, []);
  assert.deepEqual(scanSnapshots, []);
  assert.deepEqual(countSnapshots, []);
});

test('pins snapshot-scoped REST metadata reads to the published snapshot', async () => {
  const scans: { name: string; snapshotId: number | bigint | undefined }[] = [];
  const before = table('before', 9n, [], []);
  const catalog: IcebergRestCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return before;
    },
    async append() {
      return {
        metadata: {
          'current-schema-id': 0,
          'current-snapshot-id': 10n,
          schema: before.schema,
          schemas: [before.schema],
          snapshots: [{ 'snapshot-id': 10n, 'schema-id': 0 }],
        },
      };
    },
    async *scanMetadata(_id, name, settings) {
      scans.push({ name, snapshotId: settings?.snapshotId });
      yield {};
    },
  };
  const loaded = await icebergRestCatalog(catalog).loadTable(id);
  assert(hasAppend(loaded));
  await Array.fromAsync(loaded.scanMetadata?.('files') ?? []);
  const published = await loaded.append(emptyRows());

  await Array.fromAsync(published.scanMetadata?.('files', {}) ?? []);
  await Array.fromAsync(
    published.scanMetadata?.('files', { snapshotId: 7n }) ?? [],
  );
  await Array.fromAsync(published.scanMetadata?.('snapshots', {}) ?? []);
  await Array.fromAsync(published.scanMetadata?.('all_files', {}) ?? []);
  assert.deepEqual(scans, [
    { name: 'files', snapshotId: 9n },
    { name: 'files', snapshotId: 10n },
    { name: 'files', snapshotId: 7n },
    { name: 'snapshots', snapshotId: undefined },
    { name: 'all_files', snapshotId: undefined },
  ]);
});

test('uses the loaded REST table metadata reader when available', async () => {
  const scans: string[] = [];
  const before = table('before', 9n, [], []);
  before.scanMetadata = async function* (name) {
    scans.push(`table:${name}`);
    yield { snapshot_id: 9n };
  };
  const catalog: IcebergRestCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return before;
    },
    async *scanMetadata(_id, name) {
      scans.push(`catalog:${name}`);
      yield { snapshot_id: 10n };
    },
  };
  const loaded = await icebergRestCatalog(catalog).loadTable(id);
  assert.deepEqual(
    await Array.fromAsync(loaded.scanMetadata?.('snapshots') ?? []),
    [{ snapshot_id: 9n }],
  );
  assert.deepEqual(scans, ['table:snapshots']);
});

test('checks REST catalog metadata scans against the loaded table', async () => {
  const scans: (number | bigint | undefined)[] = [];
  const before = { ...table('before', 9n, [], []), metadataLocation: 'v1' };
  let current = before;
  let changeDuringScan = false;
  const catalog: IcebergRestCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return current;
    },
    async *scanMetadata(_id, _name, settings) {
      scans.push(settings?.snapshotId);
      yield {};
      if (changeDuringScan) {
        current = { ...before, metadataLocation: 'v2' };
      }
    },
  };
  const loaded = await icebergRestCatalog(catalog).loadTable(id);
  changeDuringScan = true;
  await assert.rejects(
    Array.fromAsync(loaded.scanMetadata?.('snapshots') ?? []),
    { sqlCode: 'INVALID_OPERATION', message: /Reload the table/ },
  );
  assert.deepEqual(scans, [undefined]);
  await assert.rejects(
    Array.fromAsync(loaded.scanMetadata?.('all_files') ?? []),
    { sqlCode: 'INVALID_OPERATION' },
  );
  assert.deepEqual(scans, [undefined]);
  await Array.fromAsync(loaded.scanMetadata?.('files') ?? []);
  assert.deepEqual(scans, [undefined, 9n]);
});

test('keeps published empty metadata scans empty without loading later files', async () => {
  const scans: string[] = [];
  const before = table('before', 9n, [], []);
  const catalog: IcebergRestCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return before;
    },
    async append() {
      return {
        metadata: {
          'current-schema-id': 0,
          'current-snapshot-id': -1n,
          schema: before.schema,
          schemas: [before.schema],
          snapshots: [],
        },
      };
    },
    async *scanMetadata(_id, name) {
      scans.push(name);
      yield { file_path: 'later.parquet' };
    },
  };
  const loaded = await icebergRestCatalog(catalog).loadTable(id);
  assert(hasAppend(loaded));
  const published = await loaded.append(emptyRows());

  assert.deepEqual(
    await Array.fromAsync(published.scanMetadata?.('files', {}) ?? []),
    [],
  );
  assert.deepEqual(scans, []);
  assert.deepEqual(
    await Array.fromAsync(published.scanMetadata?.('snapshots', {}) ?? []),
    [{ file_path: 'later.parquet' }],
  );
  assert.deepEqual(scans, ['snapshots']);
});

test('loads one matching state when write metadata cannot pin both schema and snapshot', async () => {
  const incompleteMetadata = [
    { schema: { fields: [] } },
    { 'current-snapshot-id': 10n },
  ];
  for (const metadata of incompleteMetadata) {
    const scanSnapshots: (number | bigint | undefined)[] = [];
    const countSnapshots: (number | bigint | undefined)[] = [];
    const before = table('before', 9n, scanSnapshots, countSnapshots);
    const publishedState = table(
      'published', 10n, scanSnapshots, countSnapshots,
    );
    const laterState = table('later', 11n, scanSnapshots, countSnapshots);
    let loads = 0;
    const catalog: IcebergRestCatalog = {
      listNamespaces: () => [],
      listTables: () => [],
      async loadTable() {
        return [before, publishedState, laterState][loads++] ?? laterState;
      },
      async append() {
        return { metadata };
      },
    };
    const loaded = await icebergRestCatalog(catalog).loadTable(id);
    assert(hasAppend(loaded));
    const published = await loaded.append(emptyRows());

    assert.equal(published.schema.fields[0]?.name, 'published');
    const batches = await Array.fromAsync(
      published.scanColumns({ columns: ['published'] }),
    );
    assert.equal(batches[0]?.columns.published?.[0], 10n);
    assert.equal(loads, 2);
    assert.deepEqual(scanSnapshots, [undefined]);
  }
});

test('passes options through REST namespace listings', async () => {
  const calls: unknown[][] = [];
  const catalog: IcebergRestCatalog = {
    listNamespaces(parent, options) {
      calls.push([parent, options]);
      return [['default']];
    },
    listTables: () => [],
    async loadTable() {
      throw new Error('Unexpected table load');
    },
  };
  const signal = new AbortController().signal;
  const rest = icebergRestCatalog(catalog);

  assert.deepEqual(
    await Array.fromAsync(await rest.listNamespaces([], { signal })),
    [['default']],
  );
  assert.deepEqual(calls, [[[], { signal }]]);
});

test('REST DELETE uses the loaded table count and wraps its committed snapshot', async () => {
  const counts: (number | bigint | undefined)[] = [];
  const scans: (number | bigint | undefined)[] = [];
  const updated = {
    ...table('id', 12n, scans, counts),
    async append(): Promise<never> { throw new Error('unexpected append'); },
  };
  const original = {
    ...updated,
    ...table('id', 11n, scans, counts),
    async deleteWhereWithCount(where: unknown) {
      assert.equal(this, original);
      assert.deepEqual(where, { op: 'eq', column: ['id'], value: 4n });
      return { table: updated, rowsAffected: 3n };
    },
    async deleteWhere(): Promise<never> {
      throw new Error('unexpected fallback'); },
  };
  const catalog = icebergRestCatalog({
    listNamespaces: () => [['default']],
    listTables: () => [id],
    async loadTable() { return original; },
  });
  const session = new SqlSession().attachCatalog('lake', catalog);
  const result = await session.execute(
    'DELETE FROM lake.default.items WHERE id = 4'
  );
  assert.equal('rowsAffected' in result && result.rowsAffected, 3n);
  assert.equal('snapshotId' in result && result.snapshotId, 12n);
  assert.deepEqual(counts, []);
  assert.deepEqual(scans, []);
});
