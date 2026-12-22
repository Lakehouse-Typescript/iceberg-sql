import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import {
  binary,
  date,
  decimal,
  file,
  icebergLocalCatalog,
  icebergRestCatalog,
  icebergSource,
  interval,
  SqlSession,
  writableIcebergSource,
} from 'iceberg-sql';
import { stringifyIcebergJson } from 'iceberg-typescript';
import type {
  IcebergLocalCatalog,
  IcebergRestCatalog,
  SqlInterval,
} from 'iceberg-sql';
import { RestCatalog } from 'iceberg-typescript/rest';
import type { RestTable } from 'iceberg-typescript/rest';
import {
  PostgreSQLCatalog,
  SQLiteCatalog,
} from 'iceberg-typescript/catalog-sql';
import { LocalTable } from 'iceberg-typescript/table';
import type { IcebergTable } from 'iceberg-typescript/table';
import { Pool } from 'pg';

type Implements<Contract, Actual extends Contract> = Actual;

type LocalCatalogCapabilities = Required<Pick<
  IcebergLocalCatalog,
  | 'createNamespace'
  | 'createOrReplaceTransaction'
  | 'createTransaction'
  | 'dropTable'
  | 'registerTable'
>>;
export type FirstPartyLocalCatalogs = Implements<
  LocalCatalogCapabilities,
  PostgreSQLCatalog | SQLiteCatalog
>;

type RestCatalogCapabilities = Required<Pick<
  IcebergRestCatalog,
  | 'compact'
  | 'createNamespace'
  | 'createOrReplaceTransaction'
  | 'createRef'
  | 'createTable'
  | 'createTransaction'
  | 'dropTable'
  | 'expireSnapshots'
  | 'fastForwardBranch'
  | 'registerTable'
  | 'removeOrphanFiles'
  | 'removeRef'
  | 'rewriteManifests'
  | 'rollback'
  | 'rollbackToTime'
  | 'scanAppends'
  | 'scanChanges'
  | 'updatePartitionSpec'
  | 'updateProperties'
  | 'updateSchema'
  | 'upgrade'
>>;
export type FirstPartyRestCatalog = Implements<
  RestCatalogCapabilities,
  RestCatalog
>;

type RestCatalogTable = Awaited<ReturnType<IcebergRestCatalog['loadTable']>>;
type RestTableCapabilities = Required<Pick<
  RestCatalogTable,
  | 'append'
  | 'deletePositions'
  | 'deleteWhere'
  | 'mergeInto'
  | 'replacePartitions'
  | 'updateWhere'
>>;
export type FirstPartyRestTable = Implements<RestTableCapabilities, RestTable>;

type FormatVersion = 1 | 2 | 3;
type PublishedTable = Pick<
  IcebergTable,
  'metadata' | 'metadataLocation' | 'schema'
> & {
  scan(): AsyncIterable<Readonly<Record<string, unknown>>, unknown, unknown>;
};
const versions: readonly FormatVersion[] = [1, 2, 3];
const exactId = 9_007_199_254_740_993n;
const postgresUrl = process.env.ICEBERG_POSTGRES_TEST_URL;
const restUrl = process.env.ICEBERG_REST_TEST_URL;

test('registered REST tables expose metadata for their loaded snapshot', async (context) => {
  const directory = await workspace(context);
  let local = await LocalTable.create(join(directory, 'orders'), {
    type: 'struct',
    'schema-id': 0,
    fields: [{ id: 1, name: 'id', type: 'long', required: true }],
  });
  local = await local.append([{ id: 1n }]);
  const catalog = await RestCatalog.connect('http://catalog.invalid', {
    allowLocalFileIO: true,
    async fetch(url) {
      const path = new URL(String(url)).pathname;
      if (path === '/v1/config') {
        return new Response('{}');
      }
      if (path !== '/v1/namespaces/test/tables/orders') {
        return Response.json({
          error: {
            message: 'Table not found',
            type: 'NoSuchTableException',
            code: 404,
          },
        }, { status: 404 });
      }
      return new Response(stringifyIcebergJson({
        metadata: local.metadata,
        'metadata-location': local.metadataLocation,
      }));
    },
  });
  const loaded = await catalog.loadTable({
    namespace: ['test'], name: 'orders',
  });
  const sql = new SqlSession().register('orders', icebergSource(loaded));
  const attached = new SqlSession().attachCatalog(
    'lake', icebergRestCatalog(catalog), ['test'],
  );
  assert.deepEqual((await attached.query(
    'SELECT COUNT(*) FROM orders.snapshots',
  )).rows, [[1n]]);
  local = await local.append([{ id: 2n }]);
  if ('scanMetadata' in loaded && typeof loaded.scanMetadata === 'function') {
    assert.deepEqual((await sql.query(
      'SELECT COUNT(*) FROM orders.snapshots',
    )).rows, [[1n]]);
    assert.deepEqual((await sql.query(
      'SELECT COUNT(*) FROM orders.files',
    )).rows, [[1n]]);
    const refreshed = new SqlSession().register(
      'orders', icebergSource(await loaded.refresh()),
    );
    assert.deepEqual((await refreshed.query(
      'SELECT COUNT(*) FROM orders.snapshots',
    )).rows, [[2n]]);
  } else {
    await assert.rejects(
      sql.query('SELECT COUNT(*) FROM orders.snapshots'),
      { sqlCode: 'UNSUPPORTED_FEATURE' },
    );
  }
  assert.deepEqual((await attached.query(
    'SELECT COUNT(*) FROM orders.snapshots',
  )).rows, [[2n]]);
  assert.deepEqual((await attached.query(
    'SELECT COUNT(*) FROM orders.files',
  )).rows, [[2n]]);
});

if (process.env.ICEBERG_INTEROP_REQUIRE_CATALOGS === '1') {
  assert(
    postgresUrl && restUrl,
    'Provide ICEBERG_POSTGRES_TEST_URL and ' +
      'ICEBERG_REST_TEST_URL for the complete catalog matrix',
  );
}

function snapshot(table: Pick<PublishedTable, 'metadata'>): bigint {
  const id = table.metadata['current-snapshot-id'];
  assert(id != null && id !== -1n);
  return id;
}

test('merges a streamed Iceberg source within a small memory budget', async (context) => {
  const path = await workspace(context);
  const table = await LocalTable.create(path, {
    type: 'struct',
    'schema-id': 0,
    fields: [
      { id: 1, name: 'id', type: 'long', required: true },
      { id: 2, name: 'value', type: 'long', required: true },
    ],
  });
  const count = 4000;
  async function* rows() {
    for (let id = 0; id < count; id++) {
      yield { id: BigInt(id), value: BigInt(id) };
    }
  }
  const initial = await table.append(rows());
  const sql = new SqlSession({
    limits: { maxWorkingMemoryBytes: 1024 * 1024 },
  }).register('orders', writableIcebergSource(initial));
  await sql.execute(
    'MERGE INTO orders AS target ' +
      'USING (SELECT id + 1 AS id, value FROM orders) AS source ' +
      'ON target.id = source.id ' +
      'WHEN MATCHED THEN UPDATE SET value = source.value + 2 ' +
      'WHEN NOT MATCHED THEN INSERT (id, value) ' +
      'VALUES (source.id, source.value + 2)',
  );
  const merged = await LocalTable.open(path);
  const result = await Array.fromAsync(merged.scan());
  assert.equal(result.length, count + 1);
  for (const row of result) {
    assert(typeof row.id === 'bigint');
    const id = row.id;
    assert.equal(row.value, id === 0n ? 0n : id + 1n);
  }
});

async function workspace(context: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'iceberg-interop-tables-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

for (const version of versions) {
  test(
    'local v' +
      `${version}` +
      ' exchanges schema changes, snapshots and writes',
    async (context) => {
      const path = await workspace(context);
      const empty = await LocalTable.create(
        path,
        {
          type: 'struct',
          'schema-id': 0,
          fields: [
            { id: 1, name: 'id', type: 'long', required: true },
            { id: 2, name: 'region', type: 'string', required: true },
            { id: 3, name: 'amount', type: 'decimal(20,2)', required: true },
          ],
        },
        { formatVersion: version },
      );
      const first = await empty.append(
        [{ id: exactId, region: 'west', amount: '123456789012345678.99' }],
        { format: 'avro' },
      );
      const evolved = await first.updateSchema((edit) => {
        edit.renameColumn('region', 'territory');
        edit.addColumn('note', 'string');
      });
      let current = await evolved.append([
        {
          id: exactId + 1n,
          territory: 'east',
          amount: '7.50',
          note: 'added',
        },
      ]);
      if (version >= 2) {
        current = await current.deleteEqual(['id'], [{ id: exactId + 1n }]);
      }

      const sql = new SqlSession().register(
        'events',
        writableIcebergSource(current),
      );
      const prior = await sql.query(
        'SELECT region, amount FROM events VERSION AS OF $1',
        { parameters: [snapshot(first)] },
      );
      assert.deepEqual(prior.rows, [
        ['west', decimal('123456789012345678.99')],
      ]);
      const live = await sql.query(
        'SELECT id, territory, note FROM events ORDER BY id',
      );
      assert.deepEqual(
        live.rows,
        version === 1
          ? [
              [exactId, 'west', null],
              [exactId + 1n, 'east', 'added'],
            ]
          : [[exactId, 'west', null]],
      );
      const joined = await sql.query(
        'SELECT id, prior.region, current.territory\n' +
          '      FROM events VERSION AS OF $1 AS prior FULL JOIN ' +
          'events AS current USING (id) ORDER BY id',
        {
          parameters: [snapshot(first)],
        },
      );
      assert.deepEqual(
        joined.rows,
        version === 1
          ? [
              [exactId, 'west', 'west'],
              [exactId + 1n, null, 'east'],
            ]
          : [[exactId, 'west', 'west']],
      );
      const month: SqlInterval = interval('1', 'interval month');
      const shifted = await sql.query(
        "SELECT $1, DATE '2024-01-31' + $1 FROM events WHERE id = $2",
        {
          parameters: [month, exactId],
        },
      );
      assert.deepEqual(shifted.rows, [[month, date('2024-02-29')]]);
      const counted = await sql.query(
        "SELECT count_if(territory = 'west'), collect_set(id) FROM " +
          'events WHERE id = $1',
        {
          parameters: [exactId],
        },
      );
      assert.deepEqual(counted.rows, [
        [1n, { kind: 'list', elements: [exactId] }],
      ]);
      const subtotals = await sql.query(
        `SELECT territory, grouping_id(), sum(id) FROM events WHERE id = $1
      GROUP BY ROLLUP(territory) ORDER BY grouping_id()`,
        { parameters: [exactId] },
      );
      assert.deepEqual(subtotals.rows, [
        ['west', 0n, exactId],
        [null, 1n, exactId],
      ]);
      const walk = await sql.query(
        'WITH RECURSIVE walk(id) AS (\n' +
          '      SELECT id FROM events WHERE id = $1\n' +
          '      UNION ALL SELECT e.id + 1 FROM walk w JOIN events e ' +
          'ON w.id = e.id WHERE e.id = $1\n' +
          '    ) SELECT id FROM walk ORDER BY id',
        { parameters: [exactId] },
      );
      assert.deepEqual(walk.rows, [[exactId], [exactId + 1n]]);

      const published = await sql.execute(
        'INSERT INTO events SELECT id + 2, territory, amount, ' +
          "'copied' FROM events WHERE id = $1",
        {
          parameters: [exactId],
        },
      );
      const reopened = await LocalTable.open(path);
      assert(published.kind === 'write');
      assert.equal(published.operation, 'append');
      assert.equal(published.rowsWritten, 1n);
      assert.equal(published.metadataLocation, reopened.metadataLocation);
      assert.equal(reopened.metadata['format-version'], version);
      const head = reopened.metadata.snapshots?.find(
        (entry) => entry['snapshot-id'] === snapshot(reopened),
      );
      assert.equal(head?.['parent-snapshot-id'], snapshot(current));
      assert.deepEqual(
        await Array.fromAsync(
          reopened.scan({
            where: { op: 'eq', column: 'id', value: exactId + 2n },
          }),
        ),
        [
          {
            id: exactId + 2n,
            territory: 'west',
            amount: '123456789012345678.99',
            note: 'copied',
          },
        ],
      );
    },
  );
}

test('local draft v4 exchanges FILE values and column-file updates', async (context) => {
  const path = await workspace(context);
  const table = await LocalTable.create(
    path,
    {
      type: 'struct',
      'schema-id': 0,
      fields: [
        { id: 1, name: 'id', type: 'long', required: true },
        { id: 2, name: 'payload', type: 'file', required: false },
        { id: 9, name: 'label', type: 'string', required: false },
      ],
    },
    { formatVersion: 4 },
  );
  const sql = new SqlSession().register(
    'assets',
    writableIcebergSource(table),
  );
  const payload = file({
    uri: null,
    offset: null,
    size: null,
    content_type: 'text/plain',
    checksum: null,
    inline: binary(Uint8Array.of(65, 66, 67)),
  });
  await sql.execute('INSERT INTO assets VALUES (1, $1, \'new\')', {
    parameters: [payload],
  });
  assert.deepEqual(
    (await sql.query('SELECT payload FROM assets')).rows,
    [[payload]],
  );
  await sql.execute("UPDATE assets SET label = 'updated' WHERE id = 1", {
    update: { columnFiles: true },
  });
  const reopened = await LocalTable.open(path);
  assert.equal(reopened.metadata['format-version'], 4);
  assert.equal((await reopened.planFiles())[0]?.file.columnFiles?.length, 1);
  assert.deepEqual(
    (await sql.query('SELECT label FROM assets')).rows,
    [['updated']],
  );
});

async function exchangeCatalogTable(
  sql: SqlSession,
  version: FormatVersion,
  load: (name: string) => Promise<PublishedTable>,
  append: (
    name: string,
    row: { id: bigint; region: string; amount: string },
  ) => Promise<unknown>,
) {
  const initial = await sql.execute(
    'CREATE TABLE orders (\n' +
      '    id BIGINT NOT NULL, region STRING NOT NULL, amount ' +
      'DECIMAL(20,2) NOT NULL\n' +
      '  ) USING ICEBERG PARTITIONED BY (region) TBLPROPERTIES ' +
      "('format-version' = '" +
      `${version}` +
      "') AS\n" +
      "    VALUES (1, 'west', 1.25), (2, 'east', 2.50)",
  );
  const created = await load('orders');
  const walk = await sql.query(
    'WITH RECURSIVE walk(id) AS (\n' +
      '    SELECT CAST(1 AS BIGINT) UNION ALL SELECT o.id + 1 ' +
      'FROM walk w JOIN orders o ON w.id = o.id\n' +
      '  ) SELECT id FROM walk ORDER BY id',
  );
  assert.deepEqual(walk.rows, [[1n], [2n], [3n]]);
  assert(
    initial.kind === 'ddl' &&
      initial.command === 'create-table-as' &&
      initial.status === 'applied',
  );
  assert.equal(initial.rowsWritten, 2n);
  assert.equal(initial.metadataLocation, created.metadataLocation);
  assert.equal(created.metadata['format-version'], version);
  assert.deepEqual(
    created.schema.fields.map(({ name, type, required }) => ({
      name,
      type,
      required,
    })),
    [
      { name: 'id', type: 'long', required: true },
      { name: 'region', type: 'string', required: true },
      { name: 'amount', type: 'decimal(20, 2)', required: true },
    ],
  );
  const spec = created.metadata['partition-specs']?.find(
    ({ 'spec-id': id }) => id === created.metadata['default-spec-id'],
  );
  assert.deepEqual(
    (spec?.fields ?? created.metadata['partition-spec'])?.map(
      ({ name, transform }) => [name, transform],
    ),
    [['region', 'identity']],
  );

  await sql.execute(
    'INSERT INTO orders SELECT id + 1, region, amount FROM ' +
      'orders VERSION AS OF $1 WHERE id = 2',
    {
      parameters: [snapshot(created)],
    },
  );
  await sql.execute(
    "MERGE INTO orders AS target USING (VALUES (1, 'east', " +
      "9.25), (4, 'west', 4.00)) AS source(id, region, amount)\n" +
      '    ON target.id = source.id\n' +
      '    WHEN MATCHED THEN UPDATE SET region = source.region, ' +
      'amount = source.amount\n' +
      '    WHEN NOT MATCHED THEN INSERT (id, region, amount) ' +
      'VALUES (source.id, source.region, source.amount)',
  );
  const merged = await load('orders');
  const records = await Array.fromAsync(merged.scan());
  assert.deepEqual(
    records.toSorted((a, b) => String(a.id).localeCompare(String(b.id))),
    [
      { id: 1n, region: 'east', amount: '9.25' },
      { id: 2n, region: 'east', amount: '2.50' },
      { id: 3n, region: 'east', amount: '2.50' },
      { id: 4n, region: 'west', amount: '4.00' },
    ],
  );
  assert.equal(merged.metadata.snapshots?.length, 3);
  assert.deepEqual(
    (
      await sql.query('SELECT id FROM orders VERSION AS OF $1 ORDER BY id', {
        parameters: [snapshot(created)],
      })
    ).rows,
    [[1n], [2n]],
  );

  await append('orders', { id: exactId, region: 'north', amount: '5.50' });
  assert.deepEqual(
    (
      await sql.query('SELECT id, amount FROM orders WHERE id = $1', {
        parameters: [exactId],
      })
    ).rows,
    [[exactId, decimal('5.50')]],
  );
}

for (const version of versions) {
  test(
    'SQLite v' +
      `${version}` +
      ' exchanges CTAS, SQL commits and native appends',
    async (context) => {
      const directory = await workspace(context);
      const path = join(directory, 'catalog.db');
      const options = {
        warehouse: join(directory, 'warehouse'),
        strictNamespaces: true,
      };
      const catalog = await SQLiteCatalog.open(path, options);
      try {
        const observer = await SQLiteCatalog.open(path, options);
        try {
          const namespace = ['interop'];
          const sql = new SqlSession().attachCatalog(
            'lake',
            icebergLocalCatalog(catalog),
            namespace,
          );
          await sql.execute('CREATE NAMESPACE lake.interop');
          await exchangeCatalogTable(
            sql,
            version,
            (name) => observer.loadTable({ namespace, name }),
            async (name, row) =>
              (await observer.loadTable({ namespace, name })).append([row]),
          );
        } finally {
          observer.close();
        }
      } finally {
        catalog.close();
      }
    },
  );
}

for (const version of versions) {
  test(
    `PostgreSQL v${version} exchanges CTAS, SQL commits and native appends`,
    {
      skip: !postgresUrl && 'Set ICEBERG_POSTGRES_TEST_URL',
    },
    async (context) => {
      assert(postgresUrl);
      const directory = await workspace(context);
      const pool = new Pool({ connectionString: postgresUrl });
      context.after(() => pool.end());
      const options = {
        name: 'iceberg_sql_' + randomUUID().replaceAll('-', ''),
        warehouse: directory,
        strictNamespaces: true,
      };
      const catalog = await PostgreSQLCatalog.open(pool, options);
      const observer = await PostgreSQLCatalog.open(pool, {
        ...options,
        initialize: false,
      });
      const namespace = ['interop'];
      const sql = new SqlSession().attachCatalog(
        'lake',
        icebergLocalCatalog(catalog),
        namespace,
      );
      await sql.execute('CREATE NAMESPACE lake.interop');
      try {
        await exchangeCatalogTable(
          sql,
          version,
          (name) => observer.loadTable({ namespace, name }),
          async (name, row) =>
            (await observer.loadTable({ namespace, name })).append([row]),
        );
      } finally {
        await observer.dropTable({ namespace, name: 'orders' });
        await observer.dropNamespace(namespace);
      }
    },
  );
}

for (const version of versions) {
  test(
    `REST v${version} exchanges CTAS, SQL commits and native appends`,
    { skip: !restUrl && 'Set ICEBERG_REST_TEST_URL' },
    async (context) => {
      assert(restUrl);
      const options = {
        allowLocalFileIO: true,
        token: process.env.ICEBERG_REST_TEST_TOKEN,
      };
      const catalog = await RestCatalog.connect(restUrl, options);
      const observer = await RestCatalog.connect(restUrl, options);
      const namespace = ['interop_' + randomUUID().replaceAll('-', '')];
      const sql = new SqlSession().attachCatalog(
        'lake',
        icebergRestCatalog(catalog),
        namespace,
      );
      await sql.execute(`CREATE NAMESPACE lake.${namespace[0]}`);
      context.after(async () => {
        for await (const id of observer.iterateTables(namespace)) {
          await observer.dropTable(id, { purge: true });
        }
        await observer.dropNamespace(namespace);
      });
      await exchangeCatalogTable(
        sql,
        version,
        (name) => observer.loadTable({ namespace, name }),
        async (name, row) => {
          await (await observer.loadTable({ namespace, name })).append([row]);
        },
      );
    },
  );
}

test(
  'REST rejects a SQL MERGE when a concurrent native writer changes its target row',
  {
    skip: !restUrl && 'Set ICEBERG_REST_TEST_URL',
  },
  async (context) => {
    assert(restUrl);
    const options = {
      allowLocalFileIO: true,
      token: process.env.ICEBERG_REST_TEST_TOKEN,
    };
    const observer = await RestCatalog.connect(restUrl, options);
    const namespace = ['interop_' + randomUUID().replaceAll('-', '')];
    const target = { namespace, name: 'orders' };
    await observer.createNamespace(namespace);
    context.after(async () => {
      for await (const id of observer.iterateTables(namespace)) {
        await observer.dropTable(id, { purge: true });
      }
      await observer.dropNamespace(namespace);
    });
    await observer.createTable(
      target,
      {
        type: 'struct',
        'schema-id': 0,
        fields: [
          { id: 1, name: 'id', type: 'long', required: true },
          { id: 2, name: 'note', type: 'string', required: true },
        ],
      },
      { properties: { 'format-version': '3' } },
    );
    await (await observer.loadTable(target)).append([
      { id: 1n, note: 'original' },
      { id: 2n, note: 'keep' },
    ]);
    const first = await observer.loadTable(target);

    const commitPath = `/namespaces/${namespace[0]}/tables/orders`;
    const statuses: number[] = [];
    const writer = await RestCatalog.connect(restUrl, {
      ...options,
      async fetch(resource, init) {
        const url = new URL(
          resource instanceof Request ? resource.url : resource,
        );
        if (!url.pathname.endsWith(commitPath) || init?.method !== 'POST') {
          return fetch(resource, init);
        }
        if (!statuses.length) {
          await (await observer.loadTable(target)).updateWhere(
            { op: 'eq', column: 'id', value: 1n },
            { note: 'native' },
          );
        }
        const response = await fetch(resource, init);
        statuses.push(response.status);
        return response;
      },
    });
    const sql = new SqlSession().attachCatalog(
      'lake',
      icebergRestCatalog(writer),
      namespace,
    );
    await assert.rejects(
      sql.execute(
        "MERGE INTO orders AS target USING (VALUES (1, 'sql'), (3, " +
          "'extra')) AS source(id, note)\n" +
          '    ON target.id = source.id\n' +
          '    WHEN MATCHED THEN UPDATE SET note = source.note\n' +
          '    WHEN NOT MATCHED THEN INSERT (id, note) VALUES ' +
          '(source.id, source.note)',
      ),
      { icebergCode: 'COMMIT_CONFLICT' },
    );
    assert.deepEqual(statuses, [409]);
    const final = await observer.loadTable(target);
    assert.equal(final.metadata.snapshots?.length, 2);
    assert.equal(
      final.metadata.snapshots?.find(
        (entry) => entry['snapshot-id'] === snapshot(final),
      )?.['parent-snapshot-id'],
      snapshot(first),
    );
    assert.deepEqual(
      (await sql.query('SELECT id, note FROM orders ORDER BY id')).rows,
      [
        [1n, 'native'],
        [2n, 'keep'],
      ],
    );
    assert.deepEqual(
      (
        await sql.query(
          'SELECT id, note FROM orders VERSION AS OF $1 ORDER BY id',
          {
            parameters: [snapshot(first)],
          },
        )
      ).rows,
      [
        [1n, 'original'],
        [2n, 'keep'],
      ],
    );
  },
);
