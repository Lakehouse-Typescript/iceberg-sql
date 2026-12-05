import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SqlSession,
  decimal,
  icebergRestCatalog,
  icebergSource,
} from '../../src/index.ts';
import type {
  IcebergRestCatalog,
  SqlRow,
  SqlTableDefinition,
} from '../../src/index.ts';
import { requireValue } from '../../src/shared/require-value.ts';
import { isList, isRecord } from '../helpers/fixture-values.ts';
import { registerWritable, rows, snapshot, tableModule } from './lake.ts';
import type { Workflow } from './lake.ts';

interface RestCatalogApi {
  connect(
    url: string,
    options: {
      allowLocalFileIO: boolean;
      token?: string;
      fetch?: (url: URL, request: RequestInit) => Promise<Response>;
    },
  ): Promise<IcebergRestCatalog>;
}

function lakeModule(name: string): string {
  return tableModule
    ? pathToFileURL(join(dirname(resolve(tableModule)), name + '.js')).href
    : 'iceberg-typescript/' + name;
}

function isRestCatalogApi(value: unknown): value is RestCatalogApi {
  return (
    typeof value === 'function' &&
    'connect' in value &&
    typeof value.connect === 'function'
  );
}

async function loadRestCatalog(): Promise<RestCatalogApi> {
  const exports: unknown = await import(lakeModule('rest'));
  assert(isRecord(exports) && isRestCatalogApi(exports.RestCatalog));
  return exports.RestCatalog;
}

interface MetadataApi {
  createMetadata(
    location: string,
    schema: SqlTableDefinition['schema'],
    options: { formatVersion: 2 },
  ): { location: string };
  parseIcebergJson(text: string): unknown;
  stringifyIcebergJson(value: unknown): string;
}

function isMetadataApi(value: unknown): value is MetadataApi {
  return (
    isRecord(value) &&
    typeof value.createMetadata === 'function' &&
    typeof value.parseIcebergJson === 'function' &&
    typeof value.stringifyIcebergJson === 'function'
  );
}

function isFixtureSchema(
  value: unknown,
): value is SqlTableDefinition['schema'] {
  return (
    isRecord(value) &&
    value.type === 'struct' &&
    typeof value['schema-id'] === 'number' &&
    isList(value.fields) &&
    value.fields.every(
      (field) =>
        isRecord(field) &&
        typeof field.id === 'number' &&
        typeof field.name === 'string' &&
        typeof field.required === 'boolean' &&
        (field.type === 'int' || field.type === 'long'),
    )
  );
}

export const delivery: Workflow[] = [
  {
    id: 26,
    title:
      'Stream a projected support lookup and close the Iceberg ' +
      'scan on early exit',
    async run(lake) {
      const requested: string[][] = [];
      let closed = 0;
      const provider = icebergSource(
        {
          async *scanColumns(options) {
            requested.push([...options.columns]);
            try {
              yield* lake.latest.scanColumns(options);
            } finally {
              closed++;
            }
          },
        },
        {
          fields: lake.latest.schema.fields,
          snapshotId: snapshot(lake.latest),
        },
      );
      const db = new SqlSession().register('orders', provider);
      const sql = 'SELECT id FROM orders WHERE region = $1 AND id = $2';
      const options = { parameters: ['us', 101n] };
      const result = await db.stream(sql, options);
      assert.deepEqual(
        result.columns.map(({ name }) => name),
        ['id'],
      );
      let first: SqlRow | undefined;
      for await (const row of result.rows) {
        first = row;
        break;
      }
      assert.deepEqual(first, [101n]);
      assert.deepEqual(requested, [['id', 'region']]);
      assert.equal(closed, 1);
      await rows(db, 'SELECT id FROM orders LIMIT 0', []);
      assert.equal(requested.length, 1);
      const controller = new AbortController();
      const stream = (
        await db.stream('SELECT id FROM orders', {
          signal: controller.signal,
        })
      ).rows[Symbol.asyncIterator]();
      assert.equal((await stream.next()).done, false);
      controller.abort();
      await assert.rejects(stream.next(), { name: 'AbortError' });
      assert.deepEqual(requested[1], ['id']);
      assert.equal(closed, 2);
    },
  },
  {
    id: 27,
    title:
      'Query orders discovered through a bearer-authenticated ' +
      'Iceberg REST catalog',
    async run(lake) {
      const listing = '/v1/namespaces/reporting/tables';
      const path = listing + '/orders';
      const listingStarted = Promise.withResolvers<void>();
      const token = 'workflow-test-token';
      const location = lake.latest.metadataLocation;
      const metadata = await readFile(new URL(location), 'utf8');
      const envelope =
        '{"metadata-location":' +
        JSON.stringify(location) +
        ',"metadata":' +
        metadata +
        '}';
      const requests: string[] = [];
      let created: string | undefined;
      const server = createServer((request, response) => {
        if (request.headers.authorization !== 'Bearer ' + token) {
          response.writeHead(401).end();
          return;
        }
        const route = new URL(request.url ?? '/', 'http://localhost')
          .pathname;
        requests.push(route);
        response.setHeader('Content-Type', 'application/json');
        if (request.method === 'POST' && route === listing) {
          const create = async () => {
            const chunks: Buffer[] = [];
            const stream: AsyncIterable<unknown, unknown, unknown> = request;
            for await (const chunk of stream) {
              assert(Buffer.isBuffer(chunk), 'Expected a binary request');
              chunks.push(chunk);
            }
            const body: unknown = JSON.parse(
              Buffer.concat(chunks).toString(),
            );
            assert(isRecord(body) && isRecord(body.schema));
            assert.equal(body.name, 'forecast');
            assert.deepEqual(body.schema.fields, [
              { id: 1, name: 'id', type: 'long', required: true },
            ]);
            const table = await lake.create('rest_forecast', [
              ['id', 'long'],
            ]);
            const metadata = await readFile(
              new URL(table.metadataLocation),
              'utf8',
            );
            created =
              '{"metadata-location":' +
              `${JSON.stringify(table.metadataLocation)}` +
              ',"metadata":' +
              `${metadata}` +
              '}';
            response.end(created);
          };
          void create().catch((error: unknown) =>
            response.writeHead(500).end(String(error)),
          );
        } else if (request.method !== 'GET') {
          response.writeHead(405).end();
        } else if (route === '/v1/config') {
          response.end('{"defaults":{},"overrides":{}}');
        } else if (route === '/v1/namespaces') {
          response.end('{"namespaces":[["reporting"]]}');
        } else if (route === '/v1/namespaces/waiting/tables') {
          listingStarted.resolve();
        } else if (route === listing) {
          const tables = created ? ['orders', 'forecast'] : ['orders'];
          response.end(
            JSON.stringify({
              identifiers: tables.map((name) => ({
                namespace: ['reporting'],
                name,
              })),
            }),
          );
        } else if (route === path) {
          response.end(envelope);
        } else if (route === listing + '/forecast' && created) {
          response.end(created);
        } else {
          response
            .writeHead(404)
            .end(
              '{"error":{"message":"Unknown test ' +
                'route","type":"NotFoundException","code":404}}',
            );
        }
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const address = server.address();
        assert(address && typeof address !== 'string');
        const restCatalog = await loadRestCatalog();
        const catalog = await restCatalog.connect(
          'http://127.0.0.1:' + address.port,
          { allowLocalFileIO: true, token },
        );
        const db = new SqlSession().attachCatalog(
          'remote',
          icebergRestCatalog(catalog),
          ['reporting'],
        );
        await rows(db, 'SHOW NAMESPACES', [['reporting']]);
        await rows(db, 'SHOW TABLES IN remote.reporting', [
          ['reporting', 'orders'],
        ]);
        const controller = new AbortController();
        const pending = db.query('SHOW TABLES IN remote.waiting', {
          signal: controller.signal,
        });
        await listingStarted.promise;
        const reason = new Error('Stopped listing');
        controller.abort(reason);
        await assert.rejects(pending, (error) => error === reason);
        await rows(
          db,
          'SELECT region, SUM(amount) AS gross FROM reporting.orders ' +
            "WHERE status = 'paid' GROUP BY region ORDER BY region",
          [
            ['apac', decimal('300.00')],
            ['eu', decimal('280.00')],
            ['us', decimal('320.00')],
          ],
        );
        await rows(
          db,
          'SELECT COUNT(*) FROM remote.reporting.orders.snapshots',
          [[2n]],
        );
        const range = {
          parameters: [snapshot(lake.baseline), snapshot(lake.latest)],
        };
        await rows(
          db,
          'SELECT id FROM TABLE_APPENDS(remote.reporting.orders, $1, ' +
            '$2) ORDER BY id',
          [[107n], [108n], [109n]],
          range,
        );
        await rows(
          db,
          'SELECT DISTINCT _change_type FROM ' +
            'TABLE_CHANGES(remote.reporting.orders, $1, $2)',
          [['INSERT']],
          range,
        );
        const query = await db.query(
          'EXPLAIN ANALYZE SELECT id FROM remote.reporting.orders ' +
            'WHERE id = 107',
        );
        const profile = requireValue(
          query.rows.at(-1),
          'Missing scan profile',
        );
        assert.equal(profile[1], 'Scan');
        assert.equal(profile[4], 1n);
        assert.equal(typeof profile[8], 'bigint');
        const forecast = await db.execute(
          'CREATE TABLE remote.reporting.forecast (id BIGINT NOT ' +
            'NULL) USING ICEBERG',
        );
        assert(
          forecast.kind === 'ddl' &&
            forecast.command === 'create-table' &&
            forecast.status === 'applied',
        );
        assert(forecast.metadataLocation);
        await rows(db, 'SHOW TABLES IN remote.reporting', [
          ['reporting', 'orders'],
          ['reporting', 'forecast'],
        ]);
        await rows(db, 'SELECT COUNT(*) FROM forecast', [[0n]]);
        assert(requests.includes('/v1/config'));
        assert(requests.includes(path));
      } finally {
        const stopped: Promise<unknown> = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await stopped;
      }
    },
  },
  {
    id: 28,
    title:
      'Append billing rows with exact 64-bit IDs and high-precision decimals',
    async run(lake) {
      const ledger = await lake.create('delivery_ledger', [
        ['entry_id', 'long'],
        ['net amount', 'decimal(20,2)'],
        ['memo', 'string', false],
      ]);
      const db = registerWritable(new SqlSession(), 'ledger', ledger);
      const write = await db.execute(
        'INSERT INTO ledger (`net amount`, entry_id) VALUES ' +
          '(9007199254740993.01, 9007199254740993), (CAST($1 AS ' +
          'DECIMAL(20,2)), $2)',
        {
          parameters: [decimal('0.015'), 9007199254740994n],
        },
      );
      assert(write.kind === 'write');
      assert.equal(write.operation, 'append');
      assert.equal(write.rowsAffected, 2n);
      assert.notEqual(write.metadataLocation, ledger.metadataLocation);
      const committed = await lake.open('delivery_ledger');
      assert.equal(committed.metadataLocation, write.metadataLocation);
      assert.equal(committed.metadata.snapshots.length, 1);
      await rows(
        db,
        'SELECT entry_id, `net amount`, memo FROM ledger ORDER BY entry_id',
        [
          [9007199254740993n, decimal('9007199254740993.01'), null],
          [9007199254740994n, decimal('0.02'), null],
        ],
      );
    },
  },
  {
    id: 29,
    title: 'Publish a monthly revenue rollup with INSERT SELECT',
    async run(lake) {
      const month = await lake.create('delivery_month', [
        ['region', 'string'],
        ['sales', 'long'],
        ['gross', 'decimal(20,2)'],
      ]);
      const db = registerWritable(lake.session(), 'monthly_revenue', month);
      const sql =
        'INSERT INTO monthly_revenue SELECT region, COUNT(*), ' +
        "SUM(amount) FROM orders WHERE status = 'paid' AND day < " +
        '$1::date GROUP BY region';
      const committed = await db.execute(sql, {
        parameters: ['2026-02-01'],
      });
      assert(committed.kind === 'write');
      assert.equal(committed.operation, 'append');
      assert.equal(committed.rowsAffected, 2n);
      await rows(
        db,
        'SELECT region, sales, gross FROM monthly_revenue ORDER BY region',
        [
          ['eu', 1n, decimal('200.00')],
          ['us', 2n, decimal('150.00')],
        ],
      );
      const empty = await db.execute(sql, { parameters: ['2026-01-01'] });
      assert(empty.kind === 'write');
      assert.equal(empty.operation, 'append');
      assert.equal(empty.rowsAffected, 0n);
      assert.equal(empty.metadataLocation, committed.metadataLocation);
      const reopened = await lake.open('delivery_month');
      assert.equal(reopened.metadata.snapshots.length, 1);
      assert.equal(await reopened.countRows(), 2n);
    },
  },
  {
    id: 30,
    title:
      'Keep the published snapshot intact when a later row fails validation',
    async run(lake) {
      const start = await (
        await lake.create('delivery_payment', [
          ['id', 'long'],
          ['amount', 'decimal(9,2)'],
        ])
      ).append([{ id: 1n, amount: '2.00' }]);
      const db = registerWritable(new SqlSession(), 'payments', start);
      await assert.rejects(
        db.execute('INSERT INTO payments VALUES (2, 3.00), (3, 10000000.00)'),
        /INSERT field amount at row 2: Decimal exceeds target precision/,
      );
      const unchanged = await lake.open('delivery_payment');
      assert.equal(snapshot(unchanged), snapshot(start));
      assert.equal(await unchanged.countRows(), 1n);
      const writes = await Promise.all([
        db.execute('INSERT INTO payments VALUES (2, 3.00)'),
        db.execute('INSERT INTO payments VALUES (3, 4.123)'),
      ]);
      for (const write of writes) {
        assert(write.kind === 'write');
        assert.equal(write.operation, 'append');
        assert.equal(write.rowsAffected, 1n);
      }
      const recovered = await lake.open('delivery_payment');
      assert.equal(
        recovered.metadata.snapshots.length,
        start.metadata.snapshots.length + 2,
      );
      assert.equal(recovered.metadataLocation, writes[1].metadataLocation);
      await rows(db, 'SELECT id, amount FROM payments ORDER BY id', [
        [1n, decimal('2.00')],
        [2n, decimal('3.00')],
        [3n, decimal('4.12')],
      ]);
    },
  },
  {
    id: 41,
    title: 'Publish a query result through a staged REST catalog commit',
    async run(lake) {
      const restCatalog = await loadRestCatalog();
      const exports: unknown = await import(lakeModule('metadata'));
      assert(isMetadataApi(exports));
      const { createMetadata, parseIcebergJson, stringifyIcebergJson } =
        exports;
      const staged = new Map<string, { location: string }>();
      const published = new Map<string, object>();
      const response = (value: unknown, status = 200) =>
        new Response(stringifyIcebergJson(value), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      const catalog = await restCatalog.connect('http://catalog.invalid', {
        allowLocalFileIO: true,
        async fetch(url, request) {
          if (url.pathname === '/v1/config') {
            return response({});
          }
          const prefix = '/v1/namespaces/reporting/tables';
          assert(url.pathname.startsWith(prefix));
          if (request.method === 'POST' && url.pathname === prefix) {
            const body = parseIcebergJson(String(request.body));
            assert(
              isRecord(body) &&
                typeof body.name === 'string' &&
                isFixtureSchema(body.schema),
            );
            assert.equal(body['stage-create'], true);
            const location = pathToFileURL(
              lake.path('staged-' + body.name),
            ).href;
            const metadata = createMetadata(location, body.schema, {
              formatVersion: 2,
            });
            staged.set(body.name, metadata);
            return response({ metadata });
          }
          const name = url.pathname.slice(prefix.length + 1);
          if (request.method === 'POST') {
            const body = parseIcebergJson(String(request.body));
            assert(isRecord(body) && isList(body.updates));
            const { requirements } = body;
            const updates = body.updates.filter(isRecord);
            assert.equal(updates.length, body.updates.length);
            assert.deepEqual(requirements, [{ type: 'assert-create' }]);
            assert(!published.has(name));
            const metadata = staged.get(name);
            const snapshot = updates.find(
              ({ action }) => action === 'add-snapshot',
            )?.snapshot;
            assert(metadata && isRecord(snapshot));
            const id = snapshot['snapshot-id'];
            assert.equal(
              updates.find(({ action }) => action === 'set-snapshot-ref')?.[
                'snapshot-id'
              ],
              id,
            );
            const envelope = {
              metadata: {
                ...metadata,
                snapshots: [snapshot],
                'current-snapshot-id': id,
                'last-sequence-number': snapshot['sequence-number'],
                'last-updated-ms': snapshot['timestamp-ms'],
                'snapshot-log': [
                  {
                    'snapshot-id': id,
                    'timestamp-ms': snapshot['timestamp-ms'],
                  },
                ],
                refs: { main: { type: 'branch', 'snapshot-id': id } },
              },
              'metadata-location':
                metadata.location + '/metadata/committed.metadata.json',
            };
            published.set(name, envelope);
            return response(envelope);
          }
          const table = published.get(name);
          return table
            ? response(table)
            : response(
                {
                  error: {
                    message: 'Table not found',
                    type: 'NoSuchTableException',
                    code: 404,
                  },
                },
                404,
              );
        },
      });
      const db = new SqlSession().attachCatalog(
        'lake',
        icebergRestCatalog(catalog),
        ['reporting'],
      );
      const created = await db.execute(
        'CREATE TABLE forecast AS SELECT 42 AS id',
      );
      assert(
        created.kind === 'ddl' &&
          created.command === 'create-table-as' &&
          created.status === 'applied',
      );
      assert.equal(created.rowsWritten, 1n);
      await rows(db, 'SELECT id FROM forecast', [[42]]);
      await assert.rejects(
        db.execute(
          'CREATE TABLE rejected (id INT) AS VALUES (1), (2147483648)',
        ),
        /signed 32-bit/,
      );
      assert(staged.has('rejected'));
      assert(!published.has('rejected'));
    },
  },
];
