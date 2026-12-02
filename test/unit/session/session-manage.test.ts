import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryTable, SqlSession } from '../../../src/index.ts';
import type { TableProvider } from '../../../src/index.ts';

function managedTable(
  manage: NonNullable<TableProvider['manage']>,
): TableProvider {
  return {
    ...memoryTable([{ name: 'id', type: 'integer' }], [[1]]),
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
    .register('bare', memoryTable([{ name: 'id', type: 'integer' }], []));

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
