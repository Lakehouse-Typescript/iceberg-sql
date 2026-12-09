import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveLimits } from '../../../src/runtime/limits.ts';
import { SessionPlanner } from '../../../src/session/session-plan.ts';
import {
  date,
  decimal,
  memorySource,
  SqlSession,
} from '../../../src/index.ts';
import type {
  AppendRequest,
  TableProviderWithCapabilities,
} from '../../../src/index.ts';
import type { RuntimeTableProvider } from '../../../src/table-source/source.ts';
import type { MutationRequest } from '../../../src/session/mutation.ts';
import { insertRows } from '../../../src/session/session-writes.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import type { SqlRow } from '../../../src/values/values.ts';

function writableTable(
  write: (request: AppendRequest) => Promise<{
    readonly rowsWritten: bigint;
    readonly snapshotId?: bigint;
    readonly metadataLocation?: string;
  }>,
  replace = false,
): TableProviderWithCapabilities {
  const table = memorySource([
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
        snapshotId: 2n,
        metadataLocation: 's3://warehouse/items/metadata/v3.json',
      };
    }),
  );

  assert.deepEqual(await db.execute("INSERT INTO items SELECT 1, 'first'"), {
    kind: 'write',
    operation: 'append',
    rowsWritten: 1n,
    snapshotId: 2n,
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
    operation: 'overwrite',
    rowsWritten: 1n,
    metadataLocation: undefined,
  });
  assert.deepEqual(rows, [[2, 'second']]);
});

test('passes an INSERT branch to the append writer', async () => {
  let branch: string | undefined;
  const table: TableProviderWithCapabilities = {
    ...writableTable(async (request) => {
      branch = request.branch;
      return { rowsWritten: 1n };
    }),
    supportsBranchWrites: true,
  };
  const db = new SqlSession().register('items', table);

  await db.execute("INSERT INTO items.branch_draft VALUES (1, 'draft')");
  assert.equal(branch, 'draft');
});

test('validates write targets, required columns, and source width', async () => {
  const requiredSource = memorySource([
    { name: 'id', type: 'integer', nullable: false },
    { name: 'label', type: 'string', nullable: false },
  ], []);
  const requiredTable: TableProviderWithCapabilities = {
    ...requiredSource,
    async append() {
      return { rowsWritten: 0n };
    },
    async replacePartitions() {
      return { rowsWritten: 0n };
    },
  };
  const db = new SqlSession()
    .register('required_items', requiredTable)
    .register('readonly_items', memorySource([
      { name: 'id', type: 'integer' },
    ], []))
    .register('branch_items', {
      ...memorySource([{ name: 'id', type: 'integer' }], []),
      async mutate() {
        return {};
      },
    });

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
  await assert.rejects(
    db.execute('DELETE FROM branch_items.branch_draft WHERE id = 1'),
    {
      sqlCode: 'UNSUPPORTED_FEATURE',
      message: 'Branch writes are unavailable for table: branch_items',
    },
  );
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
    'INSERT OVERWRITE TABLE required_items PARTITION (id, ID) ' +
      "SELECT 1, 'label'",
  ), {
    sqlCode: 'INVALID_ARGUMENT',
      message: 'PARTITION columns must be unique: ID',
  });
  await assert.rejects(db.execute(
    'INSERT OVERWRITE TABLE required_items PARTITION (missing) SELECT 1',
  ), {
    sqlCode: 'COLUMN_NOT_FOUND',
    message: 'Unknown PARTITION column: missing',
  });
  await assert.rejects(db.execute(
    'INSERT INTO readonly_items.branch_draft VALUES (1)',
  ), {
    sqlCode: 'UNSUPPORTED_FEATURE',
    message: 'Branch writes are unavailable for table: readonly_items',
  });

  const base = memorySource([{ name: 'id', type: 'integer' }], []);
  const ambiguous: TableProviderWithCapabilities = {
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
  const db = new SqlSession().register('readonly_items', memorySource([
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
  const base = memorySource([
    { name: 'id', type: 'integer' },
    { name: 'label', type: 'string' },
  ], [[1, 'before']]);
  const table: RuntimeTableProvider = {
    ...base,
    supportsBranchWrites: true,
    async mutate(request) {
      requests.push(request);
      if (request.type === 'merge') {
        mergeRows.push(await Array.fromAsync(request.rows));
      }
      return {
        rowsAffected: 1n,
        snapshotId: 17n,
        metadataLocation: 'warehouse/v1.json',
      };
    },
  };
  const db = new SqlSession().register('items', table);

  assert.deepEqual(await db.execute(
    "UPDATE items.branch_draft SET label = 'after' WHERE id = 1",
  ), {
    kind: 'write',
    operation: 'update',
    rowsAffected: 1n,
    snapshotId: 17n,
    metadataLocation: 'warehouse/v1.json',
  });
  assert.deepEqual(await db.execute(
    "MERGE INTO items.branch_draft t " +
      "USING (SELECT 1 AS id, 'merged' AS label) s ON t.id = s.id " +
      'WHEN MATCHED THEN UPDATE SET label = s.label',
  ), {
    kind: 'write',
    operation: 'merge',
    rowsAffected: 1n,
    snapshotId: 17n,
    metadataLocation: 'warehouse/v1.json',
  });
  assert.deepEqual(await db.execute(
    'DELETE FROM items.branch_draft AS t WHERE t.id = 1',
  ), {
    kind: 'write',
    operation: 'delete',
    rowsAffected: 1n,
    snapshotId: 17n,
    metadataLocation: 'warehouse/v1.json',
  });
  assert.deepEqual(await db.execute(
    'DELETE FROM items.branch_draft WHERE id = 1',
  ), {
    kind: 'write',
    operation: 'delete',
    rowsAffected: 1n,
    snapshotId: 17n,
    metadataLocation: 'warehouse/v1.json',
  });
  assert.deepEqual(requests.map(({ type }) => type), [
    'update', 'merge', 'delete', 'delete',
  ]);
  assert.deepEqual(requests.map(({ branch }) => branch), [
    'draft', 'draft', 'draft', 'draft',
  ]);
  assert.deepEqual(mergeRows, [[[1, 'merged']]]);
});

test('writes static partition values and scoped overwrite filters', async () => {
  let request: AppendRequest | undefined;
  let writtenRows: readonly SqlRow[] = [];
  const base = memorySource([
    { name: 'id', type: 'integer', nullable: false },
    { name: 'day', type: 'date', nullable: false },
    {
      name: 'amount', type: 'decimal', icebergType: 'decimal(8, 2)',
    },
    { name: 'hidden', type: 'string', hidden: true },
  ], []);
  const table: TableProviderWithCapabilities = {
    ...base,
    async replacePartitions(next) {
      request = next;
      writtenRows = await Array.fromAsync(next.rows);
      return {
        rowsWritten: BigInt(writtenRows.length),
        metadataLocation: 'warehouse/static-partition.json',
      };
    },
  };
  const db = new SqlSession().register('items', table);

  assert.deepEqual(await db.execute(
    "INSERT OVERWRITE TABLE items PARTITION (day = DATE '2024-01-01', " +
      'amount = 1.2) SELECT 1',
  ), {
    kind: 'write',
    operation: 'overwrite',
    rowsWritten: 1n,
    metadataLocation: 'warehouse/static-partition.json',
  });
  assert.ok(request);
  assert.deepEqual(request.columns.map(({ name }) => name), [
    'id', 'day', 'amount',
  ]);
  assert.deepEqual(request.staticPartitionColumns, ['day', 'amount']);
  assert(request.overwriteByRowFilter && request.overwriteByRowFilter !== true);
  assert.equal(request.overwriteByRowFilter.op, 'and');
  assert.deepEqual(writtenRows, [[
    1, date('2024-01-01'), decimal('1.20'),
  ]]);

  await db.execute(
    "INSERT OVERWRITE TABLE items PARTITION (day = DATE '2024-01-01', " +
      'amount) SELECT 1, 1.20',
  );
  assert.equal(request.overwriteByRowFilter, undefined);
  assert.deepEqual(request.partitionSpecColumns, ['day', 'amount']);
  assert.deepEqual(request.staticPartitionColumns, ['day']);
  assert.deepEqual(writtenRows, [[1, decimal('1.20'), date('2024-01-01')]]);
});

test('validates static partition values and nullable partition columns', async () => {
  const base = memorySource([
    { name: 'id', type: 'integer', nullable: false },
    { name: 'day', type: 'date' },
  ], []);
  let filter: AppendRequest['overwriteByRowFilter'];
  let writtenRows: readonly SqlRow[] = [];
  const table: TableProviderWithCapabilities = {
    ...base,
    async replacePartitions(request: AppendRequest) {
      filter = request.overwriteByRowFilter;
      writtenRows = await Array.fromAsync(request.rows);
      return { rowsWritten: BigInt(writtenRows.length) };
    },
  };
  const db = new SqlSession().register('items', table);

  assert.deepEqual(await db.execute(
    'INSERT OVERWRITE TABLE items PARTITION (day = NULL) SELECT 1',
  ), {
    kind: 'write',
    operation: 'overwrite',
    rowsWritten: 1n,
    metadataLocation: undefined,
  });
  assert.deepEqual(filter, { op: 'is-null', column: ['day'] });
  assert.deepEqual(writtenRows, [[1, null]]);

  const invalidPartitionCases: readonly (readonly [string, {
    sqlCode: 'COLUMN_NOT_FOUND' | 'INVALID_ARGUMENT';
    message?: string | RegExp;
  }])[] = [
    [
      "INSERT OVERWRITE TABLE items PARTITION (missing = 1) SELECT 1",
      { sqlCode: 'COLUMN_NOT_FOUND' },
    ],
    [
      'INSERT OVERWRITE TABLE items PARTITION ' +
        "(day = DATE '2024-01-01', DAY = DATE '2024-01-02') SELECT 1",
      { sqlCode: 'INVALID_ARGUMENT', message: /must be unique/ },
    ],
    [
      'INSERT OVERWRITE TABLE items PARTITION (day = id) SELECT 1',
      {
        sqlCode: 'INVALID_ARGUMENT',
        message: /must not reference query columns/,
      },
    ],
    [
      'INSERT OVERWRITE TABLE items PARTITION ' +
        "(day = (SELECT DATE '2024-01-01')) SELECT 1",
      {
        sqlCode: 'INVALID_ARGUMENT',
        message: /must not reference query columns/,
      },
    ],
    [
      "INSERT OVERWRITE TABLE items (id, day) PARTITION " +
        "(day = DATE '2024-01-01') SELECT 1, DATE '2024-01-01'",
      {
        sqlCode: 'INVALID_ARGUMENT',
        message: /cannot also have static PARTITION/,
      },
    ],
    [
      'INSERT OVERWRITE TABLE items (id) PARTITION (day) SELECT 1',
      {
        sqlCode: 'INVALID_ARGUMENT',
        message: /omits dynamic PARTITION column: day/,
      },
    ],
  ];
  for (const [sql, expected] of invalidPartitionCases) {
    await assert.rejects(db.execute(sql), expected);
  }

  const required = new SqlSession().register('items', {
    ...base,
    columns: [
      { name: 'id', type: 'integer', nullable: false },
      { name: 'day', type: 'date', nullable: false },
    ],
    async replacePartitions() {
      return { rowsWritten: 0n };
    },
  });
  await assert.rejects(
    required.execute(
      'INSERT OVERWRITE TABLE items PARTITION (day = NULL) SELECT 1',
    ),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /Static PARTITION column cannot be NULL/,
    },
  );

  const ambiguous: TableProviderWithCapabilities = {
    ...base,
    columns: [
      { name: 'id', type: 'integer' },
      { name: 'day', type: 'date' },
      { name: 'DAY', type: 'date' },
    ],
    async replacePartitions() {
      return { rowsWritten: 0n };
    },
  };
  const ambiguousStatement = parseSql(
    "INSERT OVERWRITE TABLE items PARTITION (day = DATE '2024-01-01') " +
      'SELECT 1',
  );
  assert.equal(ambiguousStatement.type, 'insert');
  if (ambiguousStatement.type !== 'insert') {
    throw new Error('Expected an INSERT statement');
  }
  await assert.rejects(
    insertRows(
      ambiguousStatement,
      ambiguous,
      new SessionPlanner(new Map(), resolveLimits({})),
      [],
    ),
    { sqlCode: 'AMBIGUOUS_COLUMN' },
  );
  const dynamicAmbiguous = parseSql(
    'INSERT OVERWRITE TABLE items PARTITION (day) SELECT 1',
  );
  assert.equal(dynamicAmbiguous.type, 'insert');
  if (dynamicAmbiguous.type !== 'insert') {
    throw new Error('Expected an INSERT statement');
  }
  await assert.rejects(
    insertRows(
      dynamicAmbiguous,
      ambiguous,
      new SessionPlanner(new Map(), resolveLimits({})),
      [],
    ),
    { sqlCode: 'AMBIGUOUS_COLUMN', message: /Ambiguous PARTITION column/ },
  );
  await assert.rejects(
    insertRows(
      { ...ambiguousStatement, overwrite: undefined },
      base,
      new SessionPlanner(new Map(), resolveLimits({})),
      [],
    ),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /Static PARTITION values require INSERT OVERWRITE/,
    },
  );

  const complex = new SqlSession().register('items', {
    ...memorySource([
      { name: 'id', type: 'integer' },
      {
        name: 'tags',
        type: 'list',
        icebergFieldType: { type: 'list', element: 'int' },
      },
    ], []),
    async replacePartitions() {
      return { rowsWritten: 0n };
    },
  });
  await assert.rejects(
    complex.execute(
      'INSERT OVERWRITE TABLE items PARTITION (tags = ARRAY[1]) SELECT 1',
    ),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /cannot be matched safely/,
    },
  );

  let decimalRows: readonly SqlRow[] = [];
  const defaultDecimal = new SqlSession().register('items', {
    ...memorySource([
      { name: 'id', type: 'integer' },
      { name: 'amount', type: 'decimal' },
    ], []),
    async replacePartitions(request: AppendRequest) {
      decimalRows = await Array.fromAsync(request.rows);
      return { rowsWritten: BigInt(decimalRows.length) };
    },
  });
  await assert.rejects(
    defaultDecimal.execute(
      'INSERT OVERWRITE TABLE items PARTITION (amount = 1.25) SELECT 1',
    ),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /Static PARTITION value cannot be matched safely: amount/,
    },
  );
  assert.deepEqual(decimalRows, []);
});
