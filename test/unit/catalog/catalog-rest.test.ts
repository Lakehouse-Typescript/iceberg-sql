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
  CatalogTable,
} from '../../../src/iceberg/catalog/catalog.ts';
import type {
  IcebergScanOptions,
} from '../../../src/table-source/source.ts';
import type { SchemaEdit } from '../../../src/iceberg/write/table-command.ts';
import type {
  IcebergRow,
} from '../../../src/iceberg/write/writable-table-source.ts';

function table(
  name: string,
  snapshot: bigint,
  scans: (number | bigint | undefined)[],
  counts: (number | bigint | undefined)[],
): CatalogTable {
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

type WritableCatalogTable = CatalogTable & {
  append(
    rows: AsyncIterable<IcebergRow, unknown, unknown>,
    options?: SqlOperationOptions,
  ): Promise<CatalogTable>;
};

function hasAppend(table: CatalogTable): table is WritableCatalogTable {
  return 'append' in table && typeof table.append === 'function';
}

test('pins REST reads to the metadata returned by a write', async () => {
  const scanSnapshots: (number | bigint | undefined)[] = [];
  const countSnapshots: (number | bigint | undefined)[] = [];
  const before = table('before', 9n, scanSnapshots, countSnapshots);
  const latest = table('latest', 11n, scanSnapshots, countSnapshots);
  const publishedSchema = {
    'schema-id': 1,
    fields: [{ id: 1, name: 'published', type: 'long' }],
  };
  const publishedMetadata = {
    'current-schema-id': 1,
    'current-snapshot-id': 10n,
    schema: publishedSchema,
    schemas: [publishedSchema],
    snapshots: [{ 'snapshot-id': 10n, 'schema-id': 1 }],
  };
  let loads = 0;
  const catalog: IcebergRestCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return loads++ === 0 ? before : latest;
    },
    async append() {
      return { metadata: publishedMetadata };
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
  assert.deepEqual(scanSnapshots, [10n]);

  assert.equal(await published.countRows?.(), 10n);
  assert.deepEqual(countSnapshots, [10n]);

  await Array.fromAsync(
    published.scanColumns({ columns: ['published'], snapshotId: 8n }),
  );
  assert.equal(await published.countRows?.({ snapshotId: 8n }), 8n);
  assert.deepEqual(scanSnapshots, [10n, 8n]);
  assert.deepEqual(countSnapshots, [10n, 8n]);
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
  const latest: CatalogTable = {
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
  const original: CatalogTable = {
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
    table: CatalogTable,
  ): table is CatalogTable & {
    updateSchema(edit: SchemaEdit, options?: SqlOperationOptions):
      Promise<CatalogTable>;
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
  const original: CatalogTable = {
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
  const before = table('before', 9n, scanSnapshots, countSnapshots);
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
  const published = await loaded.append(emptyRows());

  await Array.fromAsync(published.scanMetadata?.('files', {}) ?? []);
  await Array.fromAsync(
    published.scanMetadata?.('files', { snapshotId: 7n }) ?? [],
  );
  await Array.fromAsync(published.scanMetadata?.('snapshots', {}) ?? []);
  await Array.fromAsync(published.scanMetadata?.('all_files', {}) ?? []);
  assert.deepEqual(scans, [
    { name: 'files', snapshotId: 10n },
    { name: 'files', snapshotId: 7n },
    { name: 'snapshots', snapshotId: undefined },
    { name: 'all_files', snapshotId: undefined },
  ]);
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
