import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SqlSession, decimal, icebergSource } from '../../src/index.ts';
import type { IcebergField, IcebergScanTable, SqlRow } from '../../src/index.ts';
import { registerWritable, rows, snapshot, tableModule } from './lake.ts';
import type { Workflow } from './lake.ts';

interface RestCatalogApi {
  connect(url: string, options: { allowLocalFileIO: boolean; token: string }): Promise<{
    loadTable(identifier: { namespace: string[]; name: string }): Promise<IcebergScanTable & {
      metadataLocation: string;
      schema: { fields: IcebergField[] };
    }>;
  }>;
}

export const delivery: Workflow[] = [
  {
    id: 26, title: 'Stream a projected support lookup and close the Iceberg scan on early exit',
    async run(lake) {
      const requested: string[][] = [];
      let closed = 0;
      const provider = icebergSource({
        async *scanColumns(options) {
          requested.push([...options.columns]);
          try {
            yield* lake.latest.scanColumns(options);
          } finally {
            closed++;
          }
        },
      }, lake.latest.schema.fields, { snapshotId: snapshot(lake.latest) });
      const db = new SqlSession().register('orders', provider);
      const sql = 'SELECT id FROM orders WHERE region = $1 AND id = $2';
      const options = { parameters: ['us', 101n] as const };
      const result = db.stream(sql, options);
      assert.deepEqual(result.columns.map(({ name }) => name), ['id']);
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
      const stream = db.stream('SELECT id FROM orders', { signal: controller.signal }).rows[Symbol.asyncIterator]();
      assert.equal((await stream.next()).done, false);
      controller.abort();
      await assert.rejects(stream.next(), { name: 'AbortError' });
      assert.deepEqual(requested[1], ['id']);
      assert.equal(closed, 2);
    },
  },
  {
    id: 27, title: 'Query orders discovered through a bearer-authenticated Iceberg REST catalog',
    async run(lake) {
      const path = '/v1/namespaces/reporting/tables/orders';
      const token = 'workflow-test-token';
      const location = lake.latest.metadataLocation;
      const metadata = await readFile(new URL(location), 'utf8');
      const envelope = '{"metadata-location":' + JSON.stringify(location) + ',"metadata":' + metadata + '}';
      const requests: string[] = [];
      const server = createServer((request, response) => {
        if (request.method !== 'GET' || request.headers.authorization !== 'Bearer ' + token) {
          response.writeHead(401).end();
          return;
        }
        const route = new URL(request.url ?? '/', 'http://localhost').pathname;
        requests.push(route);
        response.setHeader('Content-Type', 'application/json');
        if (route === '/v1/config') response.end('{"defaults":{},"overrides":{}}');
        else if (route === path) response.end(envelope);
        else response.writeHead(404).end('{"error":{"message":"Unknown test route","type":"NotFoundException","code":404}}');
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const address = server.address();
        assert(address && typeof address !== 'string');
        const restModule = tableModule
          ? pathToFileURL(join(dirname(resolve(tableModule)), 'rest.js')).href
          : 'iceberg-typescript/rest';
        const { RestCatalog } = await import(restModule) as { RestCatalog: RestCatalogApi };
        const catalog = await RestCatalog.connect('http://127.0.0.1:' + address.port, { allowLocalFileIO: true, token });
        const table = await catalog.loadTable({ namespace: ['reporting'], name: 'orders' });
        assert.equal(table.metadataLocation, location);
        const db = new SqlSession().register('reporting.orders', icebergSource(table, table.schema.fields));
        await rows(db, "SELECT region, SUM(amount) AS gross FROM reporting.orders WHERE status = 'paid' GROUP BY region ORDER BY region",
          [['apac', decimal('300.00')], ['eu', decimal('280.00')], ['us', decimal('320.00')]]);
        assert(requests.includes('/v1/config'));
        assert(requests.includes(path));
      } finally {
        const stopped = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await stopped;
      }
    },
  },
  {
    id: 28, title: 'Append billing rows with exact 64-bit IDs and high-precision decimals',
    async run(lake) {
      const ledger = await lake.create('delivery_ledger', [
        ['entry_id', 'long'], ['net amount', 'decimal(20,2)'], ['memo', 'string', false],
      ]);
      const db = registerWritable(new SqlSession(), 'ledger', ledger);
      const write = await db.execute('INSERT INTO ledger ("net amount", entry_id) VALUES (9007199254740993.01, 9007199254740993), (CAST($1 AS DECIMAL(20,2)), $2)', {
        parameters: [decimal('0.015'), 9007199254740994n],
      });
      assert.equal(write.rowsWritten, 2n);
      assert.notEqual(write.metadataLocation, ledger.metadataLocation);
      const committed = await lake.open('delivery_ledger');
      assert.equal(committed.metadataLocation, write.metadataLocation);
      assert.equal(committed.metadata.snapshots.length, 1);
      await rows(db, 'SELECT entry_id, "net amount", memo FROM ledger ORDER BY entry_id',
        [[9007199254740993n, decimal('9007199254740993.01'), null], [9007199254740994n, decimal('0.02'), null]]);
    },
  },
  {
    id: 29, title: 'Publish a monthly revenue rollup with INSERT SELECT',
    async run(lake) {
      const month = await lake.create('delivery_month', [
        ['region', 'string'], ['sales', 'long'], ['gross', 'decimal(20,2)'],
      ]);
      const db = registerWritable(lake.session(), 'monthly_revenue', month);
      const sql = "INSERT INTO monthly_revenue SELECT region, COUNT(*), SUM(amount) FROM orders WHERE status = 'paid' AND day < $1::date GROUP BY region";
      const committed = await db.execute(sql, { parameters: ['2026-02-01'] });
      assert.equal(committed.rowsWritten, 2n);
      await rows(db, 'SELECT region, sales, gross FROM monthly_revenue ORDER BY region',
        [['eu', 1n, decimal('200.00')], ['us', 2n, decimal('150.00')]]);
      const empty = await db.execute(sql, { parameters: ['2026-01-01'] });
      assert.equal(empty.rowsWritten, 0n);
      assert.equal(empty.metadataLocation, committed.metadataLocation);
      const reopened = await lake.open('delivery_month');
      assert.equal(reopened.metadata.snapshots.length, 1);
      assert.equal(await reopened.countRows(), 2n);
    },
  },
  {
    id: 30, title: 'Keep the published snapshot intact when a later row fails validation',
    async run(lake) {
      const start = await (await lake.create('delivery_payment', [
        ['id', 'long'], ['amount', 'decimal(9,2)'],
      ])).append([{ id: 1n, amount: '2.00' }]);
      const db = registerWritable(new SqlSession(), 'payments', start);
      await assert.rejects(
        db.execute('INSERT INTO payments VALUES (2, 3.00), (3, 4.123)'),
        /INSERT field amount at row 2: Decimal exceeds target scale/,
      );
      const unchanged = await lake.open('delivery_payment');
      assert.equal(snapshot(unchanged), snapshot(start));
      assert.equal(await unchanged.countRows(), 1n);
      const writes = await Promise.all([
        db.execute('INSERT INTO payments VALUES (2, 3.00)'),
        db.execute('INSERT INTO payments VALUES (3, 4.12)'),
      ]);
      assert.deepEqual(writes.map(({ rowsWritten }) => rowsWritten), [1n, 1n]);
      const recovered = await lake.open('delivery_payment');
      assert.equal(recovered.metadata.snapshots.length, start.metadata.snapshots.length + 2);
      assert.equal(recovered.metadataLocation, writes[1].metadataLocation);
      await rows(db, 'SELECT id, amount FROM payments ORDER BY id',
        [[1n, decimal('2.00')], [2n, decimal('3.00')], [3n, decimal('4.12')]]);
    },
  },
];
