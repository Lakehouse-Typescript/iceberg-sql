import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  date,
  decimal,
  formatTimestamp,
  icebergLocalCatalog,
  SqlSession,
  timestamp,
} from '../../src/index.ts';
import type { IcebergLocalCatalog, SqlRow } from '../../src/index.ts';
import { requireValue } from '../../src/shared/require-value.ts';
import { isRecord } from '../helpers/fixture-values.ts';
import {
  register,
  registerWritable,
  rows,
  snapshot,
  tableModule,
} from './lake.ts';
import type { Workflow } from './lake.ts';

interface SQLiteCatalogApi {
  open(
    path: string,
    options: { warehouse: string; strictNamespaces: boolean },
  ): Promise<IcebergLocalCatalog & { close(): void }>;
}

function isSqliteApi(value: unknown): value is SQLiteCatalogApi {
  return (
    typeof value === 'function' &&
    'open' in value &&
    typeof value.open === 'function'
  );
}

function querySnapshot(result: {
  rows: readonly SqlRow[];
}): bigint | number {
  const id = result.rows[0]?.[0];
  assert(typeof id === 'bigint' || typeof id === 'number');
  return id;
}

function sqliteCatalogModule(): string {
  if (tableModule) {
    return pathToFileURL(join(dirname(resolve(tableModule)), 'sql.js')).href;
  }
  try {
    return import.meta.resolve('iceberg-typescript/catalog-sql');
  } catch (error) {
    if (!isRecord(error) || error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
      throw error;
    }
    return import.meta.resolve('iceberg-typescript/sql');
  }
}

export async function openSqlite(database: string, warehouse: string) {
  const exports: unknown = await import(sqliteCatalogModule());
  assert(isRecord(exports) && isSqliteApi(exports.SQLiteCatalog));
  const { SQLiteCatalog } = exports;
  return SQLiteCatalog.open(database, { warehouse, strictNamespaces: true });
}

export const sqlFeatures: Workflow[] = [
  {
    id: 31,
    title: 'Create, discover and mutate a catalog table through SQL',
    async run(lake) {
      const catalog = await openSqlite(
        lake.path('catalog.db'),
        lake.path('warehouse'),
      );
      try {
        const db = new SqlSession().attachCatalog(
          'lake',
          icebergLocalCatalog(catalog),
          ['app'],
        );
        assert.deepEqual(
          await db.execute('CREATE NAMESPACE IF NOT EXISTS lake.app'),
          { kind: 'ddl', command: 'create-namespace', status: 'applied' },
        );
        assert.deepEqual(
          await db.execute('CREATE NAMESPACE IF NOT EXISTS lake.app'),
          { kind: 'ddl', command: 'create-namespace', status: 'skipped' },
        );
        await rows(db, 'SHOW NAMESPACES', [['app']]);
        const create =
          'CREATE TABLE IF NOT EXISTS lake.app.orders (\n' +
          '          id BIGINT NOT NULL, region STRING NOT NULL, ' +
          'amount DECIMAL(10, 2), instant TIMESTAMP(9) WITH TIME ' +
          'ZONE\n' +
          '        ) USING ICEBERG PARTITIONED BY (region) ' +
          "TBLPROPERTIES ('format-version' = '3')";
        assert((await db.execute(create)).metadataLocation);
        await db.execute(create);
        await rows(db, 'SHOW TABLES IN lake.app', [['app', 'orders']]);
        await db.execute(
          'INSERT INTO orders VALUES\n' +
            "          (1, 'east', 7.50, TIMESTAMP WITH TIME ZONE " +
            "'2026-01-02T09:12:03.000000001+01:00'),\n" +
            "          (2, 'west', 8.50, NULL), (3, 'east', NULL, NULL)",
        );
        const before = querySnapshot(
          await db.query(
            'SELECT snapshot_id FROM lake.app.orders.snapshots WHERE ' +
              "operation = 'append'",
          ),
        );
        await rows(
          db,
          'SELECT id FROM orders WHERE $1 IS NOT DISTINCT FROM amount',
          [[3n]],
          { parameters: [null] },
        );
        const updated = await db.execute(
          'UPDATE orders AS t SET amount = t.amount + 1.00 WHERE ' +
            't.id IN (1, 2) AND t.amount IS DISTINCT FROM NULL',
        );
        assert(updated.kind === 'write');
        assert.equal(updated.operation, 'update');
        assert.equal(updated.rowsAffected, 2n);
        assert(updated.metadataLocation);
        const deleted = await db.execute(
          'DELETE FROM orders WHERE id <=> 3 AND amount IS DISTINCT FROM 8.50',
        );
        assert(deleted.kind === 'write');
        assert.equal(deleted.operation, 'delete');
        assert.equal(deleted.rowsAffected, 1n);
        const merged = await db.execute(
          'MERGE INTO lake.app.orders t\n' +
            "          USING (VALUES (1, 'east', 22.00), (4, 'west', " +
            '4.00)) s(external_id, region, amount) ON s.external_id = ' +
            't.id\n' +
            '          WHEN MATCHED AND t.amount < 10.0 THEN UPDATE ' +
            'SET amount = s.amount\n' +
            '          WHEN NOT MATCHED THEN INSERT (id, region, ' +
            'amount) VALUES (s.external_id, s.region, s.amount)\n' +
            '          WHEN NOT MATCHED BY SOURCE AND t.id = 2 THEN ' +
            'DELETE',
        );
        assert(merged.kind === 'write');
        assert.equal(merged.operation, 'merge');
        assert.equal(merged.rowsAffected, undefined);
        await rows(
          db,
          'SELECT id, amount, instant FROM lake.app.orders ORDER BY id',
          [
            [
              1n,
              decimal('22.00'),
              timestamp('2026-01-02T08:12:03.000000001Z'),
            ],
            [4n, decimal('4.00'), null],
          ],
        );
        const historical = 'SELECT COUNT(*) FROM orders VERSION AS OF $1';
        await rows(db, historical, [[3n]], { parameters: [before] });
        assert.equal(
          (await db.explain(historical, { parameters: [before] })).operator,
          'CountRows',
        );
        await assert.rejects(
          db.execute(
            'MERGE INTO orders t USING (VALUES (1), (1)) s(id) ON t.id ' +
              '= s.id\n' +
              "          WHEN MATCHED THEN UPDATE SET region = 'north'",
          ),
          /duplicate source keys match one target row/i,
        );
        await rows(db, 'SELECT id, region FROM orders ORDER BY id', [
          [1n, 'east'],
          [4n, 'west'],
        ]);
      } finally {
        catalog.close();
      }
    },
  },
  {
    id: 32,
    title:
      'Rank timestamped events and compute peer-aware and rolling windows',
    async run(lake) {
      const table = await lake.create('timed_events', [
        ['id', 'long'],
        ['channel', 'string'],
        ['event_time', 'timestamp'],
        ['amount', 'decimal(10,2)', false],
      ]);
      const db = registerWritable(new SqlSession(), 'events', table);
      await db.execute(`INSERT INTO events VALUES
        (1, 'a', TIMESTAMP '1969-12-31 23:59:59.999999', 1.50),
        (2, 'a', TIMESTAMP '2026-01-01 00:00:00.123456', NULL),
        (3, 'a', TIMESTAMP '2026-01-01 00:00:00.123456', 2.25),
        (4, 'a', TIMESTAMP '2026-01-02 00:00:00.123456', 3.00),
        (5, 'b', TIMESTAMP '2026-01-03 00:00:00.123456', 8.25)`);
      const result = await db.query(
        'SELECT id, event_time,\n' +
          '        RANK() OVER by_time AS rank_in_channel, ' +
          'SUM(amount) OVER by_time AS cumulative,\n' +
          '        SUM(amount) OVER (by_time ROWS BETWEEN 1 ' +
          'PRECEDING AND CURRENT ROW) AS two_events,\n' +
          '        LAG(amount) IGNORE NULLS OVER by_time AS ' +
          'previous_amount\n' +
          '        FROM events WINDOW by_time AS (PARTITION BY ' +
          'channel ORDER BY event_time) ORDER BY id',
      );
      assert.equal(result.columns[1]?.type, 'timestamp');
      assert.equal(result.columns[2]?.type, 'integer');
      const first = result.rows[0]?.[1];
      assert(
        first && typeof first === 'object' && first.kind === 'timestamp',
      );
      assert.equal(formatTimestamp(first), '1969-12-31T23:59:59.999999');
      assert.deepEqual(
        result.rows.map(([id, , ...rest]) => [id, ...rest]),
        [
          [1n, 1, decimal('1.50'), decimal('1.50'), null],
          [2n, 2, decimal('3.75'), decimal('1.50'), decimal('1.50')],
          [3n, 2, decimal('3.75'), decimal('2.25'), decimal('1.50')],
          [4n, 4, decimal('6.75'), decimal('5.25'), decimal('2.25')],
          [5n, 1, decimal('8.25'), decimal('8.25'), null],
        ],
      );
      await rows(
        db,
        'SELECT id FROM events WHERE event_time > $1 ORDER BY id',
        [[4n], [5n]],
        {
          parameters: [timestamp('2026-01-01 00:00:00.123456')],
        },
      );
      const reopened = register(
        new SqlSession(),
        'events',
        await lake.open('timed_events'),
      );
      await rows(
        reopened,
        'SELECT CAST(event_time AS DATE) FROM events WHERE id = 1',
        [[date('1969-12-31')]],
      );
    },
  },
  {
    id: 33,
    title:
      'Read an incremental range across appends, deletes and compaction',
    async run(lake) {
      const base = await (
        await lake.create('incremental', [
          ['id', 'long'],
          ['memo', 'string'],
        ])
      ).append([{ id: 1n, memo: 'old' }]);
      const appended = await base.append([{ id: 2n, memo: 'new' }]);
      const deleted = await appended.deleteEqual(['id'], [{ id: 1n }]);
      const compacted = await deleted.compact({
        selection: { rewriteAll: true },
      });
      assert.notEqual(snapshot(compacted), snapshot(deleted));
      const db = registerWritable(new SqlSession(), 'events', compacted);
      const parameters = [snapshot(base), snapshot(compacted)];
      await rows(
        db,
        'SELECT id, memo FROM TABLE_APPENDS(events, $1, $2)',
        [[2n, 'new']],
        { parameters },
      );
      await rows(
        db,
        'SELECT c.id, c._change_type, c._commit_snapshot_id FROM ' +
          'TABLE(TABLE_CHANGES(events, $1, $2)) AS c\n' +
          '        ORDER BY c._change_ordinal',
        [
          [2n, 'INSERT', snapshot(appended)],
          [1n, 'DELETE', snapshot(deleted)],
        ],
        { parameters },
      );
      await rows(
        db,
        'SELECT COUNT(*) FROM TABLE_CHANGES(events, $1, $2) WHERE ' +
          "_change_type = 'DELETE'",
        [[1n]],
        { parameters },
      );
      await assert.rejects(
        db.query('SELECT * FROM TABLE_CHANGES(events, $1, $2)', {
          parameters: [123n, snapshot(compacted)],
        }),
        /unknown or has expired/,
      );
      await db.execute('ALTER TABLE events SET IDENTIFIER FIELDS id');
      await db.execute("UPDATE events SET memo = 'edited' WHERE id = 2");
      const head = querySnapshot(
        await db.query(
          "SELECT snapshot_id FROM events.refs WHERE name = 'main'",
        ),
      );
      await rows(
        db,
        'SELECT memo, _change_type FROM TABLE_CHANGES(events, $1, $2, TRUE)',
        [
          ['new', 'UPDATE_BEFORE'],
          ['edited', 'UPDATE_AFTER'],
        ],
        { parameters: [snapshot(compacted), head] },
      );
    },
  },
  {
    id: 34,
    title: 'Overwrite only the partitions supplied by a SQL query',
    async run(lake) {
      const table = await (
        await lake.create(
          'refresh',
          [
            ['id', 'long'],
            ['region', 'string'],
          ],
          {
            partitionSpec: {
              'spec-id': 0,
              fields: [
                {
                  'source-id': 2,
                  'field-id': 1000,
                  name: 'region',
                  transform: 'identity',
                },
              ],
            },
          },
        )
      ).append([
        { id: 1n, region: 'west' },
        { id: 2n, region: 'east' },
      ]);
      const db = registerWritable(new SqlSession(), 'refresh', table);
      const result = await db.execute(
        'INSERT OVERWRITE TABLE refresh PARTITIONS SELECT 3 AS id, ' +
          "'east' AS region",
      );
      assert(result.kind === 'write');
      assert.equal(result.operation, 'overwrite');
      assert.equal(result.rowsWritten, 1n);
      await rows(db, 'SELECT id, region FROM refresh ORDER BY id', [
        [1n, 'west'],
        [3n, 'east'],
      ]);
      await rows(
        db,
        'SELECT id, region FROM refresh VERSION AS OF $1 ORDER BY id',
        [
          [1n, 'west'],
          [2n, 'east'],
        ],
        { parameters: [snapshot(table)] },
      );
      const empty = await db.execute(
        'INSERT OVERWRITE refresh PARTITIONS SELECT id, region ' +
          'FROM refresh WHERE FALSE',
      );
      assert.equal(empty.metadataLocation, result.metadataLocation);
      const wholeTable = await db.execute(
        "INSERT OVERWRITE refresh SELECT 4 AS id, 'north' AS region",
      );
      assert(wholeTable.kind === 'write');
      assert.equal(wholeTable.operation, 'overwrite');
      assert.equal(wholeTable.rowsWritten, 1n);
      await rows(db, 'SELECT id, region FROM refresh', [[4n, 'north']]);
      registerWritable(db, 'unpartitioned', lake.latest);
      await assert.rejects(
        db.execute(
          'INSERT OVERWRITE unpartitioned PARTITIONS SELECT * FROM ' +
            'unpartitioned',
        ),
        /requires a partitioned Iceberg table/,
      );
    },
  },
  {
    id: 35,
    title:
      'Publish and validate a populated table in one catalog transaction',
    async run(lake) {
      const catalog = await openSqlite(
        lake.path('ctas.db'),
        lake.path('ctas-warehouse'),
      );
      try {
        const db = new SqlSession().attachCatalog(
          'lake',
          icebergLocalCatalog(catalog),
          ['app'],
        );
        await db.execute('CREATE NAMESPACE lake.app');
        const created = await db.execute(
          'CREATE TABLE orders USING ICEBERG PARTITIONED BY (region)\n' +
            "          AS SELECT 1 AS id, 'east' AS region UNION ALL " +
            "SELECT 2, 'west'",
        );
        assert(
          created.kind === 'ddl' &&
            created.command === 'create-table-as' &&
            created.status === 'applied',
        );
        assert.equal(created.rowsWritten, 2n);
        assert(created.metadataLocation);
        await rows(db, 'SELECT * FROM orders ORDER BY id', [
          [1, 'east'],
          [2, 'west'],
        ]);
        await rows(db, 'SELECT COUNT(*) FROM orders.snapshots', [[1n]]);
        await assert.rejects(
          db.execute(
            "CREATE TABLE rejected (id INT) AS SELECT 1 UNION ALL SELECT 'no'",
          ),
          /Invalid integer: no/,
        );
        await assert.rejects(
          db.execute(
            'CREATE TABLE rejected (id INT) AS VALUES (1), (2147483648)',
          ),
          /signed 32-bit/,
        );
        await rows(db, 'SHOW TABLES', [['app', 'orders']]);
        assert.deepEqual(
          await db.execute(
            'CREATE TABLE IF NOT EXISTS orders AS SELECT 3 AS id',
          ),
          { kind: 'ddl', command: 'create-table-as', status: 'skipped' },
        );
        await rows(db, 'SELECT COUNT(*) FROM orders', [[2n]]);
        await db.execute(
          'CREATE TABLE totals AS SELECT SUM(9.99) AS amount FROM orders',
        );
        await rows(db, 'SELECT amount FROM totals', [[decimal('19.98')]]);
        const competing = await Promise.allSettled(
          [3, 4].map((id) =>
            db.execute('CREATE TABLE claimed AS SELECT $1 AS id', {
              parameters: [id],
            }),
          ),
        );
        assert.equal(
          competing.filter((result) => result.status === 'fulfilled').length,
          1,
        );
        assert.match(
          String(
            competing.find((result) => result.status === 'rejected')?.reason,
          ),
          /already exists/,
        );
        await rows(db, 'SELECT id FROM claimed', [
          [competing[0]?.status === 'fulfilled' ? 3 : 4],
        ]);
      } finally {
        catalog.close();
      }
    },
  },
  {
    id: 36,
    title: 'Evolve a schema and partition spec while retaining snapshots',
    async run(lake) {
      const catalog = await openSqlite(
        lake.path('evolve.db'),
        lake.path('evolve-warehouse'),
      );
      try {
        const db = new SqlSession().attachCatalog(
          'lake',
          icebergLocalCatalog(catalog),
          ['app'],
        );
        await db.execute('CREATE NAMESPACE lake.app');
        await db.execute(
          'CREATE TABLE events (id BIGINT, region STRING, event_day ' +
            'DATE) PARTITIONED BY (region)',
        );
        await db.execute(
          "INSERT INTO events VALUES (1, 'west', DATE '2026-01-01')",
        );
        const before = querySnapshot(
          await db.query('SELECT snapshot_id FROM events.snapshots'),
        );
        await db.execute('ALTER TABLE events ADD COLUMN detail STRING');
        await db.execute(
          'ALTER TABLE events RENAME COLUMN region TO territory',
        );
        await db.execute(
          'ALTER TABLE events ADD PARTITION FIELD days(event_day) AS day',
        );
        await db.execute(
          'ALTER TABLE events REPLACE PARTITION FIELD region WITH ' +
            'bucket(4, id) AS bucket_id',
        );
        await db.execute(
          'ALTER TABLE events DROP PARTITION FIELD bucket_id',
        );
        await db.execute(
          "INSERT INTO events VALUES (2, 'east', DATE '2026-01-02', 'new')",
        );
        await rows(
          db,
          'SELECT id, territory, detail FROM events ORDER BY id',
          [
            [1n, 'west', null],
            [2n, 'east', 'new'],
          ],
        );
        await rows(
          db,
          'SELECT region FROM events VERSION AS OF $1',
          [['west']],
          { parameters: [before] },
        );
        const partitions = (
          await db.query('SELECT partition FROM events.partitions')
        ).rows;
        assert(
          partitions.some(([value]) => {
            if (typeof value !== 'string') {
              return false;
            }
            const partition: unknown = JSON.parse(value);
            return isRecord(partition) && Object.hasOwn(partition, 'day');
          }),
        );
        await db.execute('ALTER TABLE events DROP COLUMN detail');
        assert.deepEqual(
          (await db.query('SELECT * FROM events')).columns.map(
            ({ name }) => name,
          ),
          ['id', 'territory', 'event_day'],
        );
      } finally {
        catalog.close();
      }
    },
  },
  {
    id: 37,
    title:
      'Create branches and tags and manage the snapshot head through SQL',
    async run(lake) {
      const initial = await (
        await lake.create('refs', [['id', 'long']])
      ).append([{ id: 1n }]);
      const db = registerWritable(new SqlSession(), 'events', initial);
      await db.execute(
        'ALTER TABLE events CREATE TAG period_close AS OF VERSION $1',
        { parameters: [snapshot(initial)] },
      );
      await db.execute('INSERT INTO events VALUES (2)');
      const initialId = String(snapshot(initial));
      await db.execute(`ALTER TABLE events CREATE TAG \`${initialId}\``);
      const selected = await db.query(
        'SELECT id FROM events VERSION AS OF $1',
        { parameters: [initialId] },
      );
      assert.deepEqual(selected.rows, [[1n]]);
      await db.execute('ALTER TABLE events CREATE BRANCH promoted');
      await db.execute(
        'ALTER TABLE events CREATE BRANCH IF NOT EXISTS promoted',
      );
      await assert.rejects(
        db.execute('ALTER TABLE events CREATE BRANCH promoted'),
        /already exists/,
      );
      await db.execute(
        "CALL system.rollback_to_snapshot(table => 'events', " +
          'snapshot_id => $1)',
        { parameters: [snapshot(initial)] },
      );
      await rows(db, 'SELECT id FROM events', [[1n]]);
      await db.execute(
        "CALL system.fast_forward('events', 'main', 'promoted')",
      );
      await rows(db, 'SELECT id FROM events ORDER BY id', [[1n], [2n]]);
      await rows(db, "SELECT id FROM events VERSION AS OF 'period_close'", [
        [1n],
      ]);
    },
  },
  {
    id: 38,
    title: 'Compact data, rewrite manifests and expire snapshots from SQL',
    async run(lake) {
      const table = await (
        await lake.create('maintenance', [['id', 'long']])
      ).append([{ id: 1n }]);
      const db = registerWritable(new SqlSession(), 'events', table);
      await db.execute('INSERT INTO events VALUES (2)');
      await rows(db, 'SELECT COUNT(*) FROM events.files', [[2n]]);
      await rows(db, 'SELECT COUNT(*) FROM events.manifests', [[2n]]);
      const rewritten = await db.execute(
        "CALL system.rewrite_manifests('events')",
      );
      assert(rewritten.metadataLocation);
      await rows(db, 'SELECT COUNT(*) FROM events.manifests', [[1n]]);
      await db.execute(
        "CALL system.rewrite_data_files(table => 'events', " +
          'rewrite_all => TRUE)',
      );
      await rows(db, 'SELECT COUNT(*) FROM events.files', [[1n]]);
      await db.execute(
        "CALL system.expire_snapshots(table => 'events', " +
          'older_than => $1, retain_last => 1)',
        {
          parameters: [timestamp('2099-01-01T00:00:00Z')],
        },
      );
      await rows(db, 'SELECT COUNT(*) FROM events.snapshots', [[1n]]);
      await rows(db, 'SELECT id FROM events ORDER BY id', [[1n], [2n]]);
      await assert.rejects(
        db.query('SELECT * FROM events VERSION AS OF $1', {
          parameters: [snapshot(table)],
        }),
        /Unknown snapshot/,
      );
      const head = querySnapshot(
        await db.query('SELECT snapshot_id FROM events.snapshots'),
      );
      await assert.rejects(
        db.query('SELECT * FROM TABLE_CHANGES(events, $1, $2)', {
          parameters: [snapshot(table), head],
        }),
        /unknown or has expired/,
      );
    },
  },
  {
    id: 39,
    title: 'Round-trip structs, arrays and maps and unnest them in SQL',
    async run(lake) {
      const catalog = await openSqlite(
        lake.path('nested.db'),
        lake.path('nested-warehouse'),
      );
      try {
        const db = new SqlSession().attachCatalog(
          'lake',
          icebergLocalCatalog(catalog),
          ['app'],
        );
        await db.execute('CREATE NAMESPACE lake.app');
        await db.execute(
          'CREATE TABLE orders (id BIGINT, customer STRUCT<name: ' +
            'STRING>, items ARRAY<STRUCT<sku: STRING, qty: INT>>,\n' +
            '          attributes MAP<STRING, STRING>) USING ICEBERG',
        );
        await db.execute(
          'INSERT INTO orders VALUES (1, $1, $2, $3), (2, NULL, NULL, NULL)',
          {
            parameters: [
              { kind: 'struct', fields: { name: 'User01' } },
              {
                kind: 'list',
                elements: [
                  { kind: 'struct', fields: { sku: 'A', qty: 2 } },
                  { kind: 'struct', fields: { sku: 'B', qty: 4 } },
                ],
              },
              { kind: 'map', entries: [['channel', 'mobile']] },
            ],
          },
        );
        await rows(
          db,
          'SELECT o.customer.name, items[1].sku, ' +
            "attributes['channel'], attributes['missing']\n" +
            '          FROM orders o ORDER BY id',
          [
            ['User01', 'B', 'mobile', null],
            [null, null, null, null],
          ],
        );
        await rows(
          db,
          'SELECT o.id, u.item.sku, u.pos FROM orders o\n' +
            '          LEFT JOIN UNNEST(o.items) WITH ORDINALITY AS ' +
            'u(item, pos) ON u.item.qty > 2 ORDER BY o.id, u.pos',
          [
            [1n, 'B', 2n],
            [2n, null, null],
          ],
        );
        await rows(
          db,
          'SELECT m.key, m.value FROM orders CROSS JOIN UNNEST(attributes) m',
          [['channel', 'mobile']],
        );
        await assert.rejects(
          db.execute('INSERT INTO orders (id, attributes) VALUES (3, $1)', {
            parameters: [
              {
                kind: 'map',
                entries: [
                  ['channel', 'web'],
                  ['channel', 'mobile'],
                ],
              },
            ],
          }),
          /map keys must be unique/,
        );
        await db.execute('CREATE TABLE copied AS SELECT * FROM orders');
        await rows(
          db,
          'SELECT customer.name, items[0].qty FROM copied ORDER BY id',
          [
            ['User01', 2],
            [null, null],
          ],
        );
      } finally {
        catalog.close();
      }
    },
  },
  {
    id: 40,
    title:
      'Profile SQL operators and observe Iceberg storage reads and pruning',
    async run(lake) {
      const initial = await (
        await lake.create(
          'profile',
          [
            ['id', 'long'],
            ['region', 'string'],
          ],
          {
            partitionSpec: {
              'spec-id': 0,
              fields: [
                {
                  'source-id': 2,
                  'field-id': 1000,
                  name: 'region',
                  transform: 'identity',
                },
              ],
            },
          },
        )
      ).append([
        { id: 1n, region: 'west' },
        { id: 2n, region: 'east' },
      ]);
      const table = await initial.append([{ id: 3n, region: 'north' }]);
      const db = register(new SqlSession(), 'events', table);
      const sql =
        'SELECT id FROM events WHERE region = $1 ORDER BY id LIMIT 1';
      const params = { parameters: ['east'] };
      const { columns, rows: steps } = await db.query(
        'EXPLAIN ANALYZE ' + sql, params,
      );
      assert.deepEqual(
        steps.map((row) => row[1]),
        ['Limit', 'TopN', 'Project', 'Filter', 'Scan'],
      );
      const scan = requireValue(steps.at(-1), 'Expected a scan profile');
      assert.equal(scan[4], 1n);
      assert.equal(scan[5], 1n);
      assert.equal(scan[6], 1n);
      assert.equal(scan[7], 2n);
      assert(typeof scan[8] === 'bigint' && scan[8] > 0n);
      const pathCount = scan[columns.findIndex(({ name }) =>
        name === 'storage_paths_read')];
      assert(typeof pathCount === 'bigint' && pathCount >= 1n);
      const plan = await db.explainAnalyze(sql, params);
      assert.equal(plan.operator, 'Limit');
      assert.equal(plan.outputRows, 1n);
      assert(plan.elapsedMs > 0);
      await assert.rejects(
        db.query('EXPLAIN ANALYZE DELETE FROM events'),
        /Expected SELECT/,
      );
    },
  },
  {
    id: 42,
    title: 'Prune both sides of an Iceberg join and preserve outer rows',
    async run(lake) {
      const partitionSpec = {
        'spec-id': 0,
        fields: [
          {
            'source-id': 2,
            'field-id': 1000,
            name: 'region',
            transform: 'identity',
          },
        ],
      };
      const fields: readonly [string, string][] = [
        ['id', 'long'],
        ['region', 'string'],
      ];
      const left = await (
        await lake.create('join_left', fields, { partitionSpec })
      ).append([
        { id: 1n, region: 'west' },
        { id: 2n, region: 'west' },
        { id: 3n, region: 'north' },
        { id: 4n, region: 'west' },
      ]);
      const right = await (
        await lake.create('join_right', fields, { partitionSpec })
      ).append([
        { id: 1n, region: 'east' },
        { id: 2n, region: 'north' },
        { id: 3n, region: 'east' },
      ]);
      const db = register(
        register(new SqlSession(), 'left_events', left),
        'right_events',
        right,
      );
      const filtered =
        'SELECT l.id, r.region FROM left_events l LEFT JOIN ' +
        'right_events r\n' +
        '        ON l.id = r.id AND r.region = $1 WHERE l.region = ' +
        '$2 ORDER BY l.id';
      const options = { parameters: ['east', 'west'] };
      const scans = (
        await db.query('EXPLAIN ANALYZE ' + filtered, options)
      ).rows.filter((step) => step[1] === 'Scan');
      assert.equal(scans.length, 2);
      assert.deepEqual(
        scans.map((step) => step.slice(6, 8)),
        [
          [1n, 1n],
          [1n, 1n],
        ],
      );
      assert(
        scans.some((step) =>
          String(step[2]).includes('WHERE "region" = "west"'),
        ),
      );
      assert(
        scans.some((step) =>
          String(step[2]).includes('WHERE "region" = "east"'),
        ),
      );
      await rows(
        db,
        filtered,
        [
          [1n, 'east'],
          [2n, null],
          [4n, null],
        ],
        options,
      );

      const unmatched =
        'SELECT l.id FROM left_events l LEFT JOIN right_events r ' +
        'ON l.id = r.id\n' +
        '        WHERE r.region IS NULL ORDER BY l.id';
      await rows(db, unmatched, [[4n]]);
      const nullableScan = (
        await db.query('EXPLAIN ANALYZE ' + unmatched)
      ).rows.find(
        (step) =>
          step[1] === 'Scan' && String(step[2]).startsWith('right_events'),
      );
      assert(nullableScan);
      assert.equal(nullableScan[7], 0n);
      assert(!String(nullableScan[2]).includes(' WHERE '));

      await rows(
        db,
        `SELECT l.id, r.id FROM left_events l RIGHT JOIN right_events r
        ON l.id = r.id AND l.region = 'north' ORDER BY r.id`,
        [
          [null, 1n],
          [null, 2n],
          [3n, 3n],
        ],
      );
      await rows(
        db,
        `SELECT l.id, r.id FROM left_events l FULL JOIN right_events r
        ON l.id = r.id AND r.region = 'east' ORDER BY l.id NULLS LAST, r.id`,
        [
          [1n, 1n],
          [2n, null],
          [3n, 3n],
          [4n, null],
          [null, 2n],
        ],
      );

      await rows(
        db,
        'SELECT l.region, r.region FROM left_events l FULL JOIN ' +
          'right_events r USING (id)\n' +
          '        ORDER BY id',
        [
          ['west', 'east'],
          ['west', 'north'],
          ['north', 'east'],
          ['west', null],
        ],
      );
      await rows(
        db,
        'SELECT id, l.id, r.id FROM left_events l NATURAL FULL ' +
          'JOIN right_events r\n' +
          '        WHERE id = 2 ORDER BY l.id NULLS LAST',
        [
          [2n, 2n, null],
          [2n, null, 2n],
        ],
      );
    },
  },
  {
    id: 43,
    title:
      'Prune an interval date filter and persist nanosecond ' +
      'timestamp arithmetic',
    async run(lake) {
      const catalog = await openSqlite(
        lake.path('intervals.db'),
        lake.path('intervals-warehouse'),
      );
      try {
        const db = new SqlSession().attachCatalog(
          'lake',
          icebergLocalCatalog(catalog),
          ['app'],
        );
        await db.execute('CREATE NAMESPACE lake.app');
        await db.execute(
          'CREATE TABLE events (id BIGINT, event_day DATE, ' +
            'observed_at TIMESTAMP(9))\n' +
            '          USING ICEBERG PARTITIONED BY (event_day) ' +
            "TBLPROPERTIES ('format-version' = '3')",
        );
        await db.execute(`INSERT INTO events VALUES
          (1, DATE '2024-02-28', TIMESTAMP '2024-02-28 01:25:00.000000007'),
          (2, DATE '2024-02-29', TIMESTAMP '2024-02-29 01:25:00.000000009')`);
        const query =
          'SELECT id, observed_at + INTERVAL 1 MICROSECOND AS ' +
          'shifted_at FROM events\n' +
          "          WHERE event_day >= DATE '2024-01-31' + INTERVAL " +
          '1 MONTH';
        const plan = (await db.query(`EXPLAIN ANALYZE ${query}`)).rows.find(
          (step) => step[1] === 'Scan',
        );
        assert(plan);
        assert.deepEqual(plan.slice(6, 8), [1n, 1n]);
        assert.match(String(plan[2]), /WHERE "event_day" >= 19782/);
        const dateStrings =
          'SELECT id FROM events WHERE event_day BETWEEN $1 AND $2 ' +
          'ORDER BY id';
        const options = { parameters: ['2024-2-29', '2024-02-29T12:00:00'] };
        assert.match(
          JSON.stringify(await db.explain(dateStrings, options)),
          /event_day.*19782/,
        );
        await rows(db, dateStrings, [[2n]], options);
        await db.execute(
          "CREATE TABLE shifted TBLPROPERTIES ('format-version' = " +
            "'3') AS " +
            `${query}`,
        );
        await rows(db, 'SELECT id, shifted_at FROM shifted', [
          [2n, timestamp('2024-02-29T01:25:00.000001009')],
        ]);
        await assert.rejects(
          db.execute(
            'CREATE TABLE durations AS SELECT INTERVAL 1 DAY AS duration',
          ),
          /Unsupported Iceberg SQL column type/,
        );
      } finally {
        catalog.close();
      }
    },
  },
  {
    id: 44,
    title:
      'Publish exact collections and statistical aggregates from Iceberg rows',
    async run(lake) {
      const catalog = await openSqlite(
        lake.path('aggregate.db'),
        lake.path('aggregate-warehouse'),
      );
      try {
        const db = new SqlSession().attachCatalog(
          'lake',
          icebergLocalCatalog(catalog),
          ['app'],
        );
        await db.execute('CREATE NAMESPACE lake.app');
        await db.execute(
          'CREATE TABLE samples (team STRING, id BIGINT, amount ' +
            'DECIMAL(20,2), accepted BOOLEAN, x INT, y INT)',
        );
        await db.execute(
          "INSERT INTO samples VALUES ('blue', 1, " +
            '9007199254740993.25, TRUE, 1, 2),\n' +
            "          ('blue', 2, 9007199254740993.25, FALSE, 2, 4), " +
            "('blue', 3, NULL, NULL, 3, NULL),\n" +
            "          ('red', 4, 5.25, TRUE, 4, 8)",
        );
        await db.execute(
          'CREATE TABLE rollup AS SELECT team, count_if(accepted) AS ' +
            'approved, count(DISTINCT id, amount) AS observed,\n' +
            '          collect_set(amount) AS amounts, max_by(id, ' +
            'amount) AS chosen, corr(x, y) AS association\n' +
            '          FROM samples GROUP BY team',
        );
        const result = await db.query(
          'SELECT team, approved, observed, chosen, amounts[0] AS ' +
            'amount, association\n' +
            '          FROM rollup ORDER BY team',
        );
        assert.deepEqual(
          result.columns.map(({ type }) => type),
          ['string', 'bigint', 'bigint', 'bigint', 'decimal', 'double'],
        );
        assert.deepEqual(
          result.rows.map((row) => [row[0], row[1], row[2], row[4]]),
          [
            ['blue', 1n, 2n, decimal('9007199254740993.25')],
            ['red', 1n, 1n, decimal('5.25')],
          ],
        );
        const first = result.rows[0];
        assert(first && (first[3] === 1n || first[3] === 2n));
        assert.equal(result.rows[1]?.[3], 4n);
        const correlation = first[5];
        assert(
          typeof correlation === 'number' &&
            Math.abs(correlation - 1) < 1e-12,
        );
        assert.equal(result.rows[1]?.[5], null);
      } finally {
        catalog.close();
      }
    },
  },
  {
    id: 45,
    title: 'Compute detail, subtotal, and total rows in one Iceberg scan',
    async run(lake) {
      const table = await (
        await lake.create('grouping', [
          ['region', 'string'],
          ['category', 'string', false],
          ['amount', 'long'],
        ])
      ).append([
        { region: 'west', category: 'tools', amount: 1n },
        { region: 'west', category: null, amount: 2n },
        { region: 'east', category: 'tools', amount: 3n },
      ]);
      const db = register(new SqlSession(), 'events', table);
      const query =
        'SELECT region, category, GROUPING_ID(region, category) AS ' +
        'level, SUM(amount) AS amount\n' +
        '        FROM events GROUP BY ROLLUP(region, category) ' +
        'ORDER BY level, region NULLS FIRST, category NULLS FIRST';
      const profile = (await db.query(`EXPLAIN ANALYZE ${query}`)).rows;
      const scans = profile.filter((step) => step[1] === 'Scan');
      assert.equal(scans.length, 1);
      assert.equal(scans[0]?.[6], 1n);
      assert(
        profile.some(
          (step) =>
            step[1] === 'Aggregate' &&
            String(step[2]).includes('3 grouping sets'),
        ),
      );
      await rows(db, query, [
        ['east', 'tools', 0n, 3n],
        ['west', null, 0n, 2n],
        ['west', 'tools', 0n, 1n],
        ['east', null, 1n, 3n],
        ['west', null, 1n, 3n],
        [null, null, 3n, 6n],
      ]);
      await rows(
        db,
        `SELECT sum(amount) FROM events GROUP BY GROUPING SETS ((region), ())
        ORDER BY GROUPING_ID(), sum(amount)`,
        [[3n], [3n], [6n]],
      );
    },
  },
  {
    id: 46,
    title: 'Traverse Iceberg edges and publish reachable nodes',
    async run(lake) {
      const catalog = await openSqlite(
        lake.path('graph.db'),
        lake.path('graph-warehouse'),
      );
      try {
        const db = new SqlSession().attachCatalog(
          'lake',
          icebergLocalCatalog(catalog),
          ['app'],
        );
        await db.execute('CREATE NAMESPACE lake.app');
        await db.execute(
          'CREATE TABLE edges (start_node BIGINT, end_node BIGINT, ' +
            'active BOOLEAN) PARTITIONED BY (active)',
        );
        await db.execute(
          'INSERT INTO edges VALUES (1, 2, TRUE), (1, 3, TRUE), (2, ' +
            '4, TRUE), (3, 4, TRUE), (4, 5, FALSE)',
        );
        const traversal =
          'WITH RECURSIVE walk(node, depth) MAX RECURSION LEVEL 5 AS ' +
          '(\n' +
          '          SELECT CAST($1 AS BIGINT), 0\n' +
          '          UNION ALL\n' +
          '          SELECT edges.end_node, walk.depth + 1\n' +
          '          FROM walk JOIN edges ON edges.start_node = ' +
          'walk.node\n' +
          '          WHERE edges.active = TRUE\n' +
          '        )';
        const options = { parameters: [1n] };
        const query =
          `${traversal}` +
          ' SELECT node, MIN(depth) AS distance, COUNT(*) AS paths ' +
          'FROM walk\n' +
          '          GROUP BY node ORDER BY node';
        const expected = [
          [1n, 0, 1n],
          [2n, 1, 1n],
          [3n, 1, 1n],
          [4n, 2, 2n],
        ];
        const profile = (await db.query(`EXPLAIN ANALYZE ${query}`, options))
          .rows;
        assert.equal(
          profile.find((step) => step[1] === 'RecursiveUnion')?.[4],
          5n,
        );
        const scan = profile.find((step) => step[1] === 'Scan');
        assert(scan);
        assert.equal(scan[5], 3n);
        assert.equal(scan[7], 3n);
        assert.match(String(scan[2]), /WHERE "active" = true/);
        await rows(db, query, expected, options);
        const created = await db.execute(
          `CREATE TABLE reachable AS ${query}`,
          options,
        );
        assert(
          created.kind === 'ddl' &&
            created.command === 'create-table-as' &&
            created.status === 'applied',
        );
        assert.equal(created.rowsWritten, 4n);
        await rows(db, 'SELECT * FROM reachable ORDER BY node', expected);
      } finally {
        catalog.close();
      }
    },
  },
];
