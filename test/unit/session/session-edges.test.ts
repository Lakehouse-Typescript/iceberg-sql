import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryTable, SqlSession } from '../../../src/index.ts';
import type { TableProvider } from '../../../src/index.ts';

const catalog = {
  listNamespaces: () => [],
  listTables: () => [],
  async loadTable() {
    throw new Error('Unexpected table load');
  },
};

test('rejects empty and duplicate catalog or table registrations', () => {
  const table = memoryTable([{ name: 'id', type: 'integer' }], []);
  const db = new SqlSession().attachCatalog('lake', catalog)
    .register('items', table);

  assert.throws(() => db.attachCatalog('', catalog), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Catalog already attached or name is empty: ',
  });
  assert.throws(() => db.attachCatalog('LAKE', catalog), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Catalog already attached or name is empty: LAKE',
  });
  assert.throws(() => db.register('', table), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Table already registered or name is empty: ',
  });
  assert.throws(() => db.register('ITEMS', table), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Table already registered or name is empty: ITEMS',
  });
  assert.throws(() => db.register('duplicate_columns', memoryTable([
    { name: 'id', type: 'integer' },
    { name: 'ID', type: 'integer' },
  ], [])), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Table duplicate_columns contains duplicate column names',
  });
});

test('rejects write statements on read-only session methods', async () => {
  const db = new SqlSession();
  await assert.rejects(db.explain('CREATE TABLE items (id INT)'), {
    sqlCode: 'INVALID_OPERATION',
    message: 'Expected one read-only SQL statement',
  });
  await assert.rejects(db.explainAnalyze('DELETE FROM items'), {
    sqlCode: 'INVALID_OPERATION',
    message: 'EXPLAIN ANALYZE requires a read-only query',
  });
  await assert.rejects(db.execute('SELECT 1'), {
    sqlCode: 'INVALID_OPERATION',
    message: 'Expected a write statement',
  });
  await assert.rejects(db.query('SHOW TABLES'), {
    sqlCode: 'INVALID_OPERATION',
    message: 'Attach an Iceberg catalog before using catalog SQL',
  });
});

test('checks the catalog name for management procedures', async () => {
  const db = new SqlSession().register('items', {
    ...memoryTable([{ name: 'id', type: 'integer' }], []),
    async manage() {
      return {};
    },
  } satisfies TableProvider);
  await assert.rejects(
    db.execute("CALL ghost.system.rewrite_manifests(table => 'items')"),
    {
      sqlCode: 'CATALOG_NOT_FOUND',
      message: 'Unknown Iceberg catalog: ghost',
    },
  );
});

test('checks cancellation after resolving a management target', async () => {
  const db = new SqlSession().register('items', {
    ...memoryTable([{ name: 'id', type: 'integer' }], []),
    async manage() {
      return {};
    },
  } satisfies TableProvider);
  let calls = 0;
  const controller = new AbortController();
  Object.defineProperty(controller.signal, 'throwIfAborted', {
    value() {
      calls++;
      if (calls === 2) {
        throw new DOMException('The operation was aborted', 'AbortError');
      }
    },
  });

  await assert.rejects(
    db.execute(
      "ALTER TABLE items SET TBLPROPERTIES ('owner' = 'analytics')",
      { signal: controller.signal },
    ),
    { name: 'AbortError' },
  );
  assert.equal(calls, 2);
});
