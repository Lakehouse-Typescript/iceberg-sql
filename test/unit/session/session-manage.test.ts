import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memorySource, SqlSession } from '../../../src/index.ts';
import type {
  TableProvider,
  TableProviderWriteCapabilities,
  SqlCatalog,
} from '../../../src/index.ts';

test('register_table delegates to the catalog and returns snapshot totals', async () => {
  const metadataLocation = 's3://warehouse/sales/orders/metadata/v3.json';
  const catalog: SqlCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      assert.fail('Registration does not load the destination');
    },
    async registerTable(id, location) {
      assert.deepEqual(id, { namespace: ['recovery'], name: 'orders' });
      assert.equal(location, metadataLocation);
      return {
        metadataLocation,
        metadata: {
          'current-snapshot-id': 9007199254740993n,
          snapshots: [{
            'snapshot-id': 9007199254740993n,
            summary: {
              'total-records': '9007199254740995', 'total-data-files': '2',
            },
          }],
        },
      };
    },
  };
  const db = new SqlSession().attachCatalog('lake', catalog, ['recovery']);
  assert.deepEqual(await db.execute(
    "CALL lake.system.register_table(table => 'orders', metadata_file => $1)",
    { parameters: [metadataLocation] },
  ), {
    kind: 'registration',
    metadataLocation,
    current_snapshot_id: 9007199254740993n,
    total_records_count: 9007199254740995n,
    total_data_files_count: 2n,
  });
});

test('register_table reports when the catalog does not support registration', async () => {
  const db = new SqlSession().attachCatalog('lake', {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      assert.fail('Registration does not load the destination');
    },
  }, ['recovery']);

  await assert.rejects(db.execute(
    "CALL lake.system.register_table(table => 'orders', " +
      "metadata_file => 's3://warehouse/orders/metadata/v1.json')",
  ), {
    sqlCode: 'UNSUPPORTED_FEATURE',
    message: 'This Iceberg catalog does not register tables',
  });
});

test('register_table returns null totals for absent and invalid snapshot metadata', async () => {
  const results = [
    { metadataLocation: 'metadata/empty.json' },
    {
      metadataLocation: 'metadata/no-snapshot.json',
      metadata: { 'current-snapshot-id': -1n },
    },
    {
      metadataLocation: 'metadata/invalid-counts.json',
      metadata: {
        'current-snapshot-id': 7n,
        snapshots: [{
          'snapshot-id': 7n,
          summary: {
            'total-records': 'unknown',
            'total-data-files': '9223372036854775808',
          },
        }],
      },
    },
  ];
  const catalog: SqlCatalog = {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      assert.fail('Registration does not load the destination');
    },
    async registerTable() {
      return results.shift() ?? {};
    },
  };
  const db = new SqlSession().attachCatalog('lake', catalog, ['recovery']);
  const sql =
    "CALL lake.system.register_table(table => 'orders', metadata_file => " +
    "'s3://warehouse/orders/metadata/v1.json')";

  for (const metadataLocation of [
    'metadata/empty.json',
    'metadata/no-snapshot.json',
  ]) {
    assert.deepEqual(await db.execute(sql), {
      kind: 'registration',
      metadataLocation,
      current_snapshot_id: null,
      total_records_count: null,
      total_data_files_count: null,
    });
  }
  assert.deepEqual(await db.execute(sql, {
    signal: new AbortController().signal,
  }), {
    kind: 'registration',
    metadataLocation: 'metadata/invalid-counts.json',
    current_snapshot_id: 7n,
    total_records_count: null,
    total_data_files_count: null,
  });
});

function managedTable(
  manage: NonNullable<TableProviderWriteCapabilities['manage']>,
): TableProvider & TableProviderWriteCapabilities {
  return {
    ...memorySource([{ name: 'id', type: 'integer' }], [[1]]),
    manage,
  };
}

test('executes ALTER TABLE and procedure actions through the table provider', async () => {
  const calls: unknown[][] = [];
  const db = new SqlSession().register('items', managedTable(
    async (action, parameters, signal) => {
      calls.push([action, parameters, signal]);
      return {
        status: 'skipped',
        metadataLocation: 's3://warehouse/items/metadata/v2.json',
      };
    },
  ));

  const alter = await db.execute(
    "ALTER TABLE items SET TBLPROPERTIES ('owner' = 'analytics')",
  );
  assert.deepEqual(alter, {
    kind: 'ddl',
    command: 'alter-table',
    status: 'skipped',
    metadataLocation: 's3://warehouse/items/metadata/v2.json',
  });

  const call = await db.execute(
    "CALL system.rewrite_manifests(table => 'items')",
  );
  assert.deepEqual(call, {
    kind: 'maintenance',
    metadataLocation: 's3://warehouse/items/metadata/v2.json',
  });
  assert.deepEqual(calls.map(([action]) => action), [
    { type: 'set-properties', properties: { owner: 'analytics' } },
    { type: 'rewrite-manifests' },
  ]);
  assert.deepEqual(calls.map(([, parameters]) => parameters), [[], []]);
});

test('defaults applied status and reports missing or unmanaged targets', async () => {
  const db = new SqlSession()
    .register('items', managedTable(async () => ({})))
    .register('bare', memorySource([{ name: 'id', type: 'integer' }], []));

  assert.deepEqual(await db.execute(
    "ALTER TABLE items SET TBLPROPERTIES ('owner' = 'analytics')",
  ), {
    kind: 'ddl', command: 'alter-table', status: 'applied',
    metadataLocation: undefined,
  });
  await assert.rejects(
    db.execute("CALL system.rewrite_manifests(table => 'missing')"),
    { sqlCode: 'TABLE_NOT_FOUND', message: 'Unknown table: missing' },
  );
  await assert.rejects(
    db.execute(
      "CALL system.rewrite_manifests(table => 'bare')",
    ),
    {
      sqlCode: 'UNSUPPORTED_FEATURE',
      message: 'Table management is unavailable: bare',
    },
  );
});

test('returns orphan cleanup details from a maintenance procedure', async () => {
  const report = {
    metadataLocation: 'file:///items/metadata/v1.json',
    candidates: ['orphan.parquet'],
    deleted: ['orphan.parquet'],
    skipped: [],
  };
  const db = new SqlSession().register(
    'items',
    managedTable(async (action) => {
      assert.equal(action.type, 'remove-orphan-files');
      return { orphanFileCleanup: report };
    }),
  );

  assert.deepEqual(await db.execute(
    "CALL system.remove_orphan_files(table => 'items', dry_run => TRUE)",
  ), {
    kind: 'maintenance',
    metadataLocation: undefined,
    orphanFileCleanup: report,
  });
});
