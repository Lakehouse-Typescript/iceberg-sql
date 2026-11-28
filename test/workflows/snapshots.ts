import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { memoryTable, SqlSession } from '../../src/index.ts';
import { register, rows, snapshot } from './lake.ts';
import type { LakeTable, Workflow } from './lake.ts';

async function locateRow(table: LakeTable, id: bigint) {
  const [match, ...duplicates] = await Array.fromAsync(table.scan({
    columns: ['_file', '_pos'],
    where: { op: 'eq', column: 'id', value: id },
  }));
  assert(match && duplicates.length === 0, 'Expected exactly one physical row location');
  assert(typeof match._file === 'string');
  assert(typeof match._pos === 'bigint' || typeof match._pos === 'number');
  return { path: match._file, position: match._pos };
}

export const snapshots: Workflow[] = [
  {
    id: 16, title: 'Reconcile newly ingested orders across two pinned snapshots',
    async run(lake) {
      const db = register(new SqlSession(), 'orders_before', lake.latest, { snapshotId: snapshot(lake.baseline) });
      register(db, 'orders_after', lake.latest, { snapshotId: snapshot(lake.latest) });
      await rows(db, 'SELECT o.id FROM orders_after o LEFT JOIN orders_before b ON o.id = b.id WHERE b.id IS NULL ORDER BY o.id',
        [[107n], [108n], [109n]]);
    },
  },
  {
    id: 17, title: 'Repeat a closed-period report from a named Iceberg tag',
    async run(lake) {
      const tagged = await lake.latest.setRef('period_close', snapshot(lake.baseline), 'tag');
      const db = register(new SqlSession(), 'published_orders', tagged, { ref: 'period_close' });
      register(db, 'current_orders', tagged);
      await rows(db, 'SELECT MAX(id) AS last_reported, COUNT(id) AS orders FROM published_orders', [[106n, 6n]]);
      await rows(db, 'SELECT MAX(id) AS newest, COUNT(id) AS orders FROM current_orders', [[109n, 9n]]);
    },
  },
  {
    id: 18, title: 'Reconstruct the incident view as of an exact commit time',
    async run(lake) {
      const table = await lake.create('incident_events', [['id', 'long'], ['status', 'string']]);
      const first = await table.append([{ id: 1n, status: 'investigating' }]);
      const before = first.metadata.snapshots.find((entry) => entry['snapshot-id'] === snapshot(first));
      assert(before);
      await delay(Math.max(1, before['timestamp-ms'] - Date.now() + 1));
      const latest = await first.append([{ id: 2n, status: 'resolved' }]);
      const current = latest.metadata.snapshots.find((entry) => entry['snapshot-id'] === snapshot(latest));
      assert(current && current['timestamp-ms'] > before['timestamp-ms']);
      const db = register(new SqlSession(), 'incident_events', latest, { asOf: new Date(before['timestamp-ms']) });
      await rows(db, 'SELECT id, status FROM incident_events ORDER BY id', [[1n, 'investigating']]);
    },
  },
  {
    id: 19, title: 'Audit snapshot lineage and commit operations through SQL',
    async run(lake) {
      const history = await Array.fromAsync(lake.latest.scanMetadata('snapshots'));
      const entries = history.map(({ snapshot_id, parent_id, operation }) => {
        assert(typeof snapshot_id === 'bigint' || typeof snapshot_id === 'number');
        assert(parent_id === null || typeof parent_id === 'bigint' || typeof parent_id === 'number');
        assert(typeof operation === 'string');
        return [BigInt(snapshot_id), parent_id === null ? null : BigInt(parent_id), operation];
      });
      const db = new SqlSession().register('order_commits', memoryTable([
        { name: 'snapshot_id', type: 'bigint' },
        { name: 'parent_id', type: 'bigint', nullable: true },
        { name: 'operation', type: 'string' },
      ], entries));
      await rows(db, 'SELECT snapshot_id, parent_id, operation FROM order_commits WHERE snapshot_id = $1',
        [[BigInt(snapshot(lake.latest)), BigInt(snapshot(lake.baseline)), 'append']], { parameters: [snapshot(lake.latest)] });
      await rows(db, 'SELECT COUNT(snapshot_id) AS versions FROM order_commits', [[2n]]);
    },
  },
  {
    id: 20, title: 'Read historical Parquet files after renaming a column by field ID',
    async run(lake) {
      const table = await lake.create('rename_contacts', [['id', 'long'], ['display_name', 'string']]);
      const before = await table.append([{ id: 1n, display_name: 'Asha' }]);
      const fieldId = before.schema.fields.find(({ name }) => name === 'display_name')?.id;
      const renamed = await before.updateSchema((schema) => { schema.renameColumn('display_name', 'full_name'); });
      assert.equal(renamed.schema.fields.find(({ name }) => name === 'full_name')?.id, fieldId);
      await renamed.append([{ id: 2n, full_name: 'Ren' }]);
      const db = register(new SqlSession(), 'contacts', await lake.open('rename_contacts'));
      await rows(db, 'SELECT id, full_name FROM contacts ORDER BY id', [[1n, 'Asha'], [2n, 'Ren']]);
    },
  },
  {
    id: 21, title: 'Expose a nullable column across records written before and after schema evolution',
    async run(lake) {
      const table = await lake.create('evolve_tickets', [['id', 'long'], ['team', 'string']]);
      const before = await table.append([{ id: 1n, team: 'support' }]);
      const evolved = await before.updateSchema((schema) => { schema.addColumn('priority', 'int'); });
      const after = await evolved.append([{ id: 2n, team: 'support', priority: 2 }]);
      const db = register(new SqlSession(), 'tickets', after);
      await rows(db, 'SELECT id, priority FROM tickets ORDER BY id', [[1n, null], [2n, 2]]);
      await rows(db, 'SELECT COUNT(priority) AS triaged FROM tickets', [[1n]]);
    },
  },
  {
    id: 22, title: 'Remove one duplicate physical record using an Iceberg v2 position delete',
    async run(lake) {
      const table = await lake.create('duplicate_clicks', [['id', 'long'], ['event', 'string']]);
      const before = await table.append([
        { id: 1n, event: 'open' }, { id: 2n, event: 'purchase' }, { id: 3n, event: 'purchase' },
      ]);
      const location = await locateRow(before, 3n);
      const after = await before.deletePositions([location]);
      const deletes = await Array.fromAsync(after.scanMetadata('delete_files'));
      assert.equal(deletes.length, 1);
      assert.equal(Number(deletes[0].content), 1);
      assert.equal(Number(deletes[0].record_count), 1);
      const db = register(new SqlSession(), 'clicks', after);
      register(db, 'clicks_before', after, { snapshotId: snapshot(before) });
      await rows(db, "SELECT id FROM clicks WHERE event = 'purchase' ORDER BY id", [[2n]]);
      await rows(db, "SELECT count(id) AS original_purchases FROM clicks_before WHERE event = 'purchase'", [[2n]]);
    },
  },
  {
    id: 23, title: 'Apply an Iceberg v2 equality delete while preserving a later record for the same key',
    async run(lake) {
      const table = await lake.create('payment_status', [['id', 'long'], ['merchant', 'string'], ['status', 'string']]);
      const before = await table.append([
        { id: 1n, merchant: 'example-shop', status: 'duplicate' },
        { id: 2n, merchant: 'other-shop', status: 'settled' },
        { id: 3n, merchant: 'example-shop', status: 'stale' },
      ]);
      const deleted = await before.deleteEqual(['merchant'], [{ merchant: 'example-shop' }]);
      const deletes = await Array.fromAsync(deleted.scanMetadata('delete_files'));
      assert.equal(deletes.length, 1);
      assert.equal(Number(deletes[0].content), 2);
      const after = await deleted.append([{ id: 4n, merchant: 'example-shop', status: 'settled' }]);
      const db = register(new SqlSession(), 'payments', after);
      await rows(db, 'SELECT id, status FROM payments ORDER BY id', [[2n, 'settled'], [4n, 'settled']]);
    },
  },
  {
    id: 24, title: 'Filter suppressed events through an Iceberg v3 Puffin deletion vector',
    async run(lake) {
      const table = await lake.create('moderated_events', [['id', 'long'], ['channel', 'string']], { formatVersion: 3 });
      const before = await table.append([
        { id: 1n, channel: 'comments' }, { id: 2n, channel: 'comments' }, { id: 3n, channel: 'reactions' },
      ]);
      const location = await locateRow(before, 2n);
      const after = await before.deletePositions([location]);
      const vectors = await Array.fromAsync(after.scanMetadata('delete_files'));
      assert.equal(vectors.length, 1);
      assert.equal(String(vectors[0].file_format).toLowerCase(), 'puffin');
      assert.equal(vectors[0].referenced_data_file, location.path);
      assert(Number(vectors[0].content_size_in_bytes) > 0);
      const db = register(new SqlSession(), 'events', await lake.open('moderated_events'));
      await rows(db, 'SELECT channel, COUNT(id) AS visible FROM events GROUP BY channel ORDER BY channel',
        [['comments', 1n], ['reactions', 1n]]);
    },
  },
  {
    id: 25, title: 'Refresh one regional inventory partition in an atomic snapshot',
    async run(lake) {
      const table = await lake.create('regional_inventory', [['id', 'long'], ['region', 'string'], ['on_hand', 'int']], {
        partitionSpec: {
          'spec-id': 0,
          fields: [{ 'source-id': 2, 'field-id': 1000, name: 'region', transform: 'identity' }],
        },
      });
      const before = await table.append([
        { id: 1n, region: 'east', on_hand: 10 }, { id: 2n, region: 'east', on_hand: 12 }, { id: 3n, region: 'west', on_hand: 8 },
      ]);
      const after = await before.replacePartitions([{ id: 4n, region: 'east', on_hand: 18 }]);
      assert.equal(after.metadata.snapshots.length, before.metadata.snapshots.length + 1);
      const current = await lake.open('regional_inventory');
      assert.equal(snapshot(current), snapshot(after));
      const db = register(new SqlSession(), 'inventory', current);
      register(db, 'inventory_before', current, { snapshotId: snapshot(before) });
      await rows(db, 'SELECT id, region, on_hand FROM inventory ORDER BY id', [[3n, 'west', 8], [4n, 'east', 18]]);
      await rows(db, 'SELECT region, SUM(on_hand) AS available FROM inventory_before GROUP BY region ORDER BY region',
        [['east', 22n], ['west', 8n]]);
    },
  },
];
