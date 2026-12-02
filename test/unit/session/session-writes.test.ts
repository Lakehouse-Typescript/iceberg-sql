import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveLimits } from '../../../src/runtime/limits.ts';
import { SessionPlanner } from '../../../src/session/session-plan.ts';
import { memoryTable, SqlSession } from '../../../src/index.ts';
import type { AppendRequest, TableProvider } from '../../../src/index.ts';
import type { MutationRequest } from '../../../src/session/mutation.ts';
import { insertRows } from '../../../src/session/session-writes.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import type { SqlRow } from '../../../src/values/values.ts';

function writableTable(
  write: (request: AppendRequest) => Promise<{
    readonly rowsWritten: bigint;
    readonly metadataLocation?: string;
  }>,
  replace = false,
): TableProvider {
  const table = memoryTable([
    { name: 'id', type: 'integer', nullable: false },
    { name: 'label', type: 'string' },
    { name: 'hidden', type: 'string', hidden: true },
  ], []);
  return {
    ...table,
    ...(replace
      ? { replacePartitions: write }
      : { append: write }),
  };
}

test('inserts visible columns and returns append metadata', async () => {
  const writes: { columns: readonly string[]; rows: readonly SqlRow[] }[] = [];
  const db = new SqlSession().register(
    'items',
    writableTable(async (request) => {
      const rows = await Array.fromAsync(request.rows);
      writes.push({
        columns: request.columns.map(({ name }) => name),
        rows,
      });
      return {
        rowsWritten: BigInt(rows.length),
        metadataLocation: 's3://warehouse/items/metadata/v3.json',
      };
    }),
  );

  assert.deepEqual(await db.execute("INSERT INTO items SELECT 1, 'first'"), {
    kind: 'write',
    rowsAffected: 1n,
    metadataLocation: 's3://warehouse/items/metadata/v3.json',
  });
  assert.deepEqual(writes, [{
    columns: ['id', 'label'],
    rows: [[1, 'first']],
  }]);
});

test('overwrites partitions through the replacement writer', async () => {
  let rows: readonly SqlRow[] = [];
  const db = new SqlSession().register(
    'items',
    writableTable(async (request) => {
      rows = await Array.fromAsync(request.rows);
      return { rowsWritten: BigInt(rows.length) };
    }, true),
  );

  assert.deepEqual(await db.execute(
    "INSERT OVERWRITE TABLE items PARTITIONS SELECT 2, 'second'",
  ), {
    kind: 'write',
    rowsWritten: 1n,
    metadataLocation: undefined,
  });
  assert.deepEqual(rows, [[2, 'second']]);
});

test('validates write targets, required columns, and source width', async () => {
  const requiredSource = memoryTable([
    { name: 'id', type: 'integer', nullable: false },
    { name: 'label', type: 'string', nullable: false },
  ], []);
  const requiredTable: TableProvider = {
    ...requiredSource,
    async append() {
      return { rowsWritten: 0n };
    },
  };
  const db = new SqlSession()
    .register('required_items', requiredTable)
    .register('readonly_items', memoryTable([
      { name: 'id', type: 'integer' },
    ], []));

  await assert.rejects(db.execute('INSERT INTO absent VALUES (1)'), {
    sqlCode: 'TABLE_NOT_FOUND',
    message: 'Unknown table: absent',
  });
  await assert.rejects(db.execute('INSERT INTO readonly_items VALUES (1)'), {
    sqlCode: 'INVALID_OPERATION',
    message: 'Table is read-only: readonly_items',
  });
  await assert.rejects(db.execute(
    'INSERT OVERWRITE TABLE readonly_items PARTITIONS SELECT 1',
  ), {
    sqlCode: 'UNSUPPORTED_FEATURE',
    message: 'Partition overwrite is unavailable for table: readonly_items',
  });
  await assert.rejects(db.execute(
    'INSERT INTO required_items (id) SELECT 1',
  ), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'INSERT omits required column: label',
  });
  await assert.rejects(db.execute(
    'INSERT INTO required_items (missing) SELECT 1',
  ), {
    sqlCode: 'COLUMN_NOT_FOUND',
    message: 'Unknown INSERT target column: missing',
  });
  await assert.rejects(db.execute(
    'INSERT INTO required_items (id, ID) SELECT 1, 2',
  ), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'INSERT target columns must be unique',
  });
  await assert.rejects(db.execute(
    'INSERT INTO required_items (id, label) SELECT 1, 2, 3',
  ), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'INSERT source and target have different column counts',
  });
  await assert.rejects(db.execute(
    'INSERT INTO readonly_items.branch_draft VALUES (1)',
  ), {
    sqlCode: 'UNSUPPORTED_FEATURE',
    message: 'Branch writes are unavailable for table: readonly_items',
  });

  const base = memoryTable([{ name: 'id', type: 'integer' }], []);
  const ambiguous: TableProvider = {
    ...base,
    columns: [
      { name: 'id', type: 'integer' },
      { name: 'ID', type: 'integer' },
    ],
    async append() {
      return { rowsWritten: 0n };
    },
  };
  const parsed = parseSql('INSERT INTO ambiguous_items (id) SELECT 1');
  assert.equal(parsed.type, 'insert');
  if (parsed.type !== 'insert') {
    throw new Error('Expected an INSERT statement');
  }
  await assert.rejects(
    insertRows(
      parsed,
      ambiguous,
      new SessionPlanner(new Map(), resolveLimits({})),
      [],
    ),
    { sqlCode: 'AMBIGUOUS_COLUMN', message: /Ambiguous INSERT target column/ },
  );
});

test('reports mutation errors for absent and read-only tables', async () => {
  const db = new SqlSession().register('readonly_items', memoryTable([
    { name: 'id', type: 'integer' },
  ], [[1]]));

  await assert.rejects(
    db.execute('UPDATE absent SET id = 2'),
    { sqlCode: 'TABLE_NOT_FOUND', message: 'Unknown table: absent' },
  );
  await assert.rejects(
    db.execute('DELETE FROM readonly_items'),
    {
      sqlCode: 'UNSUPPORTED_FEATURE',
      message: 'Row mutations are unavailable for table: readonly_items',
    },
  );
});

test('executes row mutations and prepares MERGE sources for the table', async () => {
  const requests: MutationRequest[] = [];
  const mergeRows: SqlRow[][] = [];
  const base = memoryTable([
    { name: 'id', type: 'integer' },
    { name: 'label', type: 'string' },
  ], [[1, 'before']]);
  const table: TableProvider = {
    ...base,
    supportsBranchWrites: true,
    async mutate(request) {
      requests.push(request);
      if (request.type === 'merge') {
        mergeRows.push(await Array.fromAsync(request.rows));
      }
      return { rowsAffected: 1n, metadataLocation: 'warehouse/v1.json' };
    },
  };
  const db = new SqlSession().register('items', table);

  assert.deepEqual(await db.execute(
    "UPDATE items.branch_draft SET label = 'after' WHERE id = 1",
  ), {
    kind: 'write',
    rowsAffected: 1n,
    metadataLocation: 'warehouse/v1.json',
  });
  assert.deepEqual(await db.execute(
    "MERGE INTO items.branch_draft t " +
      "USING (SELECT 1 AS id, 'merged' AS label) s ON t.id = s.id " +
      'WHEN MATCHED THEN UPDATE SET label = s.label',
  ), {
    kind: 'write',
    rowsAffected: 1n,
    metadataLocation: 'warehouse/v1.json',
  });
  assert.deepEqual(requests.map(({ type }) => type), ['update', 'merge']);
  assert.deepEqual(requests.map(({ branch }) => branch), ['draft', 'draft']);
  assert.deepEqual(mergeRows, [[[1, 'merged']]]);
});
