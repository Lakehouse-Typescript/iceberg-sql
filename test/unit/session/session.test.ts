import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SqlError,
  SqlLimitError,
  SqlSession,
  SqlSyntaxError,
  binary,
  decimal,
  getSqlErrorCode,
  icebergSource,
  memorySource,
  time,
  writableIcebergSource,
} from '../../../src/index.ts';
import type {
  Column,
  IcebergMutationTable,
  IcebergScanTable,
  ScanRequest,
  SqlErrorCode,
  SqlRow,
  TableProvider,
  TableProviderWithCapabilities,
} from '../../../src/index.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import { mutationRequest } from '../../../src/session/mutation.ts';
import { requireValue } from '../../../src/shared/require-value.ts';
import {
  rename,
  reuse,
  valuesRelation,
} from '../../../src/session/session-relations.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import type {
  IcebergColumnBatch,
  IcebergScanOptions,
} from '../../../src/table-source/source.ts';
import type {
  IcebergRow,
} from '../../../src/iceberg/write/writable-table-source.ts';

test('relabels and reuses relations while retaining VALUES type metadata', async () => {
  const parseValues = (sql: string) => {
    const statement = parseSql(sql);
    if (statement.type !== 'values') {
      throw new Error('Expected VALUES statement');
    }
    return statement;
  };
  const floats = valuesRelation(
    parseValues('VALUES (CAST(1 AS FLOAT)), (CAST(2 AS FLOAT))'),
    [],
  );
  assert.equal(floats.columns[0]?.icebergType, 'float');
  assert.deepEqual(await Array.fromAsync(floats.rows()), [[1], [2]]);

  const columns: Relation['columns'] = [
    { name: 'id', type: 'integer' },
    { name: 'label', type: 'string' },
  ];
  const recursivePlan: Relation['plan'] = { operator: 'RecursiveUnion' };
  const relation: Relation = {
    columns,
    plan: recursivePlan,
    async *rows() {
      yield [1, 'one'];
    },
    projectSlots(slots) {
      return {
        columns: slots.map((slot) => requireValue(
          columns[slot], 'Expected a projected column',
        )),
        plan: recursivePlan,
        async *rows() {
          yield slots.map((slot) => [1, 'one'][slot] ?? null);
        },
      };
    },
    async runColumnPartitions<T>(): Promise<readonly T[] | undefined> {
      return [];
    },
    rowNumber: {
      slot: 0,
      async *rows() {
        yield [1, 'one'];
      },
    },
    leftJoinCounts: {
      leftWidth: 1,
      async count() {
        return undefined;
      },
    },
    emptyAggregate() {
      return [0];
    },
  };
  const aliased = rename(relation, 'q', [{ name: 'key' }], 'lake');
  assert.deepEqual(
    aliased.columns.map(({ name, qualifier, namespace }) =>
      [name, qualifier, namespace]),
    [['key', 'q', 'lake'], ['label', 'q', 'lake']],
  );
  assert.equal(aliased.runColumnPartitions, undefined);
  assert.equal(aliased.rowNumber, relation.rowNumber);
  assert.equal(aliased.leftJoinCounts, relation.leftJoinCounts);
  assert.equal(aliased.emptyAggregate, relation.emptyAggregate);
  assert.deepEqual(aliased.projectSlots?.([0])?.columns, [
    { name: 'key', type: 'integer', qualifier: 'q', namespace: 'lake' },
  ]);
  assert.equal(rename(relation, 'q').runColumnPartitions,
    relation.runColumnPartitions);
  assert.throws(() => rename(relation, 'q', [
    { name: 'a' }, { name: 'b' }, { name: 'c' },
  ]), { sqlCode: 'INVALID_ARGUMENT' });

  assert.equal(reuse(relation), relation);
  const cached = reuse(relation, true, true);
  assert.equal(cached.rowNumber, relation.rowNumber);
  assert.deepEqual(await Array.fromAsync(cached.rows()), [[1, 'one']]);
  assert.deepEqual(await Array.fromAsync(cached.rows()), [[1, 'one']]);

  const longRelation: Relation = {
    columns: [],
    plan: { operator: 'Values' },
    async *rows() {
      for (let index = 0; index < 1_024; index++) {
        yield [];
      }
    },
  };
  assert.equal(
    (await Array.fromAsync(reuse(longRelation).rows(
      new AbortController().signal,
    ))).length,
    1_024,
  );
});

test('plans correlated subqueries over derived and UNNEST sources', async () => {
  const db = new SqlSession()
    .register('outer_values', memorySource(
      [{ name: 'id', type: 'integer' }],
      [[1], [3]],
    ))
    .register('inner_values', memorySource(
      [{ name: 'id', type: 'integer' }],
      [[1], [3]],
    ));

  assert.deepEqual((await db.query(
    'SELECT o.id IN (SELECT d.id FROM ' +
      '(SELECT i.id FROM inner_values i) d WHERE d.id = o.id) ' +
      'FROM outer_values o ORDER BY o.id',
  )).rows, [[true], [true]]);
  assert.deepEqual((await db.query(
    'SELECT o.id IN (SELECT u.x FROM UNNEST(ARRAY[1, 2]) AS u(x) ' +
      'WHERE u.x = o.id) FROM outer_values o ORDER BY o.id',
  )).rows, [[true], [false]]);

  assert.deepEqual((await db.query(
    'SELECT (SELECT COUNT(*) FROM inner_values WHERE id < 0) ' +
      'FROM outer_values LIMIT 1',
  )).rows, [[0n]]);
  assert.deepEqual((await db.query(
    'SELECT (SELECT COUNT(*) FROM inner_values i WHERE i.id = o.id) ' +
      'FROM VALUES (9) AS o(id)',
  )).rows, [[0n]]);
});

test('uses distinct statistics for eligible approximate counts', async () => {
  const table = memorySource([
    { name: 'id', type: 'integer', distinctValues: 4 },
  ], [[1], [2]]);
  let scans = 0;
  const provider: TableProvider = {
    ...table,
    scan(request) {
      scans++;
      return table.scan(request);
    },
  };
  const db = new SqlSession().register('items', provider);

  assert.deepEqual((await db.query(
    'SELECT approx_count_distinct(id) FROM items',
  )).rows, [[4n]]);
  assert.equal(scans, 0);
});

test('rejects snapshot selection from a common table expression', async () => {
  const sql = new SqlSession();
  await assert.rejects(
    sql.explain(
      'WITH source AS (SELECT 1 AS id) ' +
        'SELECT * FROM source FOR VERSION AS OF 1',
    ),
    {
      sqlCode: 'INVALID_OPERATION',
      message: 'Snapshot selection requires an Iceberg table: source',
    },
  );
});

test('rejects case-only column collisions at registration', async () => {
  const db = new SqlSession();
  const upper: Column = { name: 'ID', type: 'integer' };
  const lower = { ...upper, name: 'id' };
  assert.throws(
    () => db.register('items', memorySource([upper, lower], [])),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: 'Table items contains duplicate column names',
    },
  );
  db.register('items', memorySource([upper], [[1]]));
  const result = await db.query('SELECT * FROM items');
  assert.equal(result.columns[0]?.name, 'ID');
  assert.deepEqual((await db.query('SELECT id FROM items')).rows, [[1]]);
});

test('pushes exact scan terms and retains unsupported filters locally', async () => {
  const scans: IcebergScanOptions[] = [];
  const table = icebergSource({
    exactColumnPredicates: true,
    schema: {
      fields: [
        { id: 1, name: 'id', type: 'int' },
        { id: 2, name: 'label', type: 'string' },
      ],
    },
    async *scanColumns(options) {
      scans.push(options);
      const rows = options.where?.op === 'eq' && options.where.value === 1
        ? [[1, 'keep']]
        : [[1, 'keep'], [2, '']];
      yield {
        rowCount: rows.length,
        columns: {
          id: rows.map(([id]) => id),
          label: rows.map(([, label]) => label),
        },
      };
    },
  });
  const db = new SqlSession().register('items', table);
  const exact = await db.query('SELECT id FROM items WHERE id = 1');
  assert.deepEqual(exact.rows, [[1]]);
  assert.deepEqual(scans[0]?.where, {
    op: 'eq', column: ['id'], value: 1,
  });
  const result = await db.query(
    'SELECT id FROM items WHERE id = 1 AND length(label) > 0',
  );
  assert.deepEqual(result.rows, [[1]]);
  assert.deepEqual(scans[1]?.where, {
    op: 'eq', column: ['id'], value: 1,
  });
});

test('pushes every exact join filter and removes the residual WHERE clause', async () => {
  const pushed: (ScanRequest['where'])[] = [];
  const pushable = (): TableProviderWithCapabilities => {
    const table = memorySource([{ name: 'id', type: 'integer' }], [[1], [2]]);
    return {
      ...table,
      supportsPredicatePushdown: true,
      exactColumnPredicates: true,
      scan(request) {
        pushed.push(request.where);
        return table.scan(request);
      },
    };
  };
  const db = new SqlSession()
    .register('left_rows', pushable())
    .register('right_rows', pushable());

  const result = await db.query(
    'SELECT l.id, r.id FROM left_rows l JOIN right_rows r ' +
      'ON l.id = r.id WHERE l.id > 0 AND r.id > 0',
  );
  assert.deepEqual(result.rows, [[1, 1], [2, 2]]);
  assert.equal(pushed.length, 2);
  assert(pushed.every((predicate) => predicate?.op === 'gt'));

  const reordered = await new SqlSession()
    .register('left_rows', pushable())
    .register('right_rows', pushable())
    .register('third_rows', pushable())
    .query(
      'SELECT l.id FROM left_rows l CROSS JOIN right_rows r ' +
        'CROSS JOIN third_rows t WHERE l.id > 0',
    );
  assert.equal(reordered.rows.length, 8);
});

test('captures one registered table provider view per statement', async () => {
  const columns: readonly Column[] = [{ name: 'id', type: 'integer' }];
  let current = memorySource(columns, [[1]]);
  let snapshots = 0;
  const provider: TableProviderWithCapabilities = {
    get columns() {
      return current.columns;
    },
    scan(request: ScanRequest) {
      return current.scan(request);
    },
    snapshotForStatement() {
      snapshots++;
      const captured = current;
      return {
        columns: captured.columns,
        scan: (request: ScanRequest) => captured.scan(request),
      };
    },
  };
  const db = new SqlSession().register('versions', provider);
  const query =
    'SELECT left_side.id, right_side.id FROM versions left_side ' +
    'CROSS JOIN versions right_side';
  assert.deepEqual((await db.query(query)).rows, [[1, 1]]);
  assert.equal(snapshots, 1);

  current = memorySource(columns, [[2]]);
  assert.deepEqual((await db.query(query)).rows, [[2, 2]]);
  assert.equal(snapshots, 2);
});

test('keeps Iceberg UUID string predicates local', async () => {
  const uuid = 'f79c3e09-677c-4bbd-a479-3f349cb785e7';
  const table = memorySource(
    [{ name: 'id', type: 'string', icebergType: 'uuid' }],
    [[uuid]],
  );
  const pushed: (ScanRequest['where'])[] = [];
  const db = new SqlSession().register('uuid_rows', {
    ...table,
    supportsPredicatePushdown: true,
    scan(request: ScanRequest) {
      pushed.push(request.where);
      if (request.where) {
        throw new Error('UUID predicates must stay local');
      }
      return table.scan(request);
    },
  });
  assert.deepEqual(
    (await db.query("SELECT id FROM uuid_rows WHERE id = 'abc'")).rows,
    [],
  );
  assert.deepEqual(
    (await db.query(
      `SELECT id FROM uuid_rows WHERE id = '${uuid.toUpperCase()}'`,
    )).rows,
    [],
  );
  assert.deepEqual(pushed, [undefined, undefined]);
});

test('evaluates UUID DELETE predicates locally when Iceberg cannot push them', () => {
  const uuid = 'f79c3e09-677c-4bbd-a479-3f349cb785e7';
  const table = memorySource(
    [{ name: 'id', type: 'string', icebergType: 'uuid' }],
    [],
  );
  const statement = parseSql(
    `DELETE FROM uuid_rows WHERE id = '${uuid.toUpperCase()}'`,
  );
  if (statement.type !== 'delete') {
    throw new Error('Expected DELETE statement');
  }
  const request = mutationRequest(statement, table, []);
  assert.equal(request.type, 'delete');
  if (request.type === 'delete') {
    assert.equal(request.where.op, 'runtime');
    assert.equal(request.where.evaluate([uuid.toUpperCase()]), true);
    assert.equal(request.where.evaluate([uuid]), false);
  }
});

test('reads Iceberg UUID, binary, fixed, time, and variant through a catalog', async () => {
  const uuid = 'f79c3e09-677c-4bbd-a479-3f349cb785e7';
  const bytes = Uint8Array.of(0, 255);
  const variant = { metadata: Uint8Array.of(1, 0, 0), value: Uint8Array.of(0) };
  const table = {
    schema: {
      fields: [
        { name: 'id', type: 'int' },
        { name: 'uid', type: 'uuid' },
        { name: 'payload', type: 'binary' },
        { name: 'fixed', type: 'fixed[2]' },
        { name: 'stamp', type: 'time' },
        { name: 'document', type: 'variant' },
        {
          name: 'nested',
          type: { type: 'struct', fields: [{ name: 'stamp', type: 'time' }] },
        },
      ],
    },
    async *scanColumns({ columns }) {
      const values = new Map<string, unknown[]>([
        ['id', [1, 2]],
        ['uid', [uuid, null]],
        ['payload', [bytes, Uint8Array.of(255)]],
        ['fixed', [bytes, null]],
        ['stamp', [12_345_678n, null]],
        ['document', [variant, null]],
        ['nested', [{ stamp: 12_345_678n }, null]],
      ]);
      yield {
        rowCount: 2,
        columns: Object.fromEntries(
          columns.map((name) => [name, values.get(name) ?? []]),
        ),
      };
    },
  } satisfies IcebergScanTable;
  const db = new SqlSession()
    .register('items', icebergSource(table))
    .attachCatalog('lake', {
      listNamespaces: () => [],
      listTables: () => [],
      loadTable: async () => table,
    });
  assert.deepEqual(
    (await db.query('SELECT id FROM items ORDER BY id')).rows,
    [[1], [2]],
  );
  const result = await db.query(
    'SELECT uid, payload, fixed, stamp, document, nested.stamp ' +
      'FROM lake.default.items WHERE stamp >= $1 AND payload = $2',
    { parameters: [time(12_345_678n), binary(bytes)] },
  );
  assert.deepEqual(result.rows, [[
    uuid, binary(bytes), binary(bytes), time(12_345_678n),
    { kind: 'variant', ...variant }, time(12_345_678n),
  ]]);
  assert.deepEqual(
    result.columns.map(({ type }) => type),
    ['string', 'binary', 'binary', 'time', 'variant', 'time'],
  );
  assert.equal(result.columns[2]?.icebergType, 'fixed[2]');
  assert.deepEqual(
    (await db.query("SELECT id FROM items WHERE uid = 'invalid'")).rows,
    [],
  );
});

test('reads nullable top-level Iceberg FILE values as NULL', async () => {
  const table = {
    schema: { fields: [{ name: 'attachment', type: 'file' }] },
    async *scanColumns({ columns }: IcebergScanOptions) {
      yield {
        rowCount: 1,
        columns: Object.fromEntries(columns.map((name) => [name, [null]])),
      };
    },
  } satisfies IcebergScanTable;
  const sql = new SqlSession().register('documents', icebergSource(table));

  assert.deepEqual((await sql.query('SELECT attachment FROM documents')).rows,
    [[null]]);
  assert.deepEqual(
    (await sql.query('SELECT attachment IS NULL FROM documents')).rows,
    [[true]],
  );
  assert.deepEqual(
    (await sql.query('SELECT COUNT(attachment) FROM documents')).rows,
    [[0n]],
  );
});

function session(): SqlSession {
  return new SqlSession()
    .register(
      'orders',
      memorySource(
        [
          { name: 'id', type: 'integer' },
          { name: 'customer', type: 'string' },
        ],
        [
          [1, 'a'],
          [2, 'b'],
          [3, null],
          [4, 'a'],
        ],
      ),
    )
    .register(
      'items',
      memorySource(
        [
          { name: 'order_id', type: 'integer' },
          { name: 'price', type: 'decimal' },
        ],
        [
          [1, decimal('2.15')],
          [1, decimal('3.20')],
          [2, null],
          [4, decimal('19.25')],
        ],
      ),
    );
}

test('reports stable codes from parsing, planning and streaming', async () => {
  const db = session();
  await assert.rejects(db.query('SELECT\nFROM orders'), (error) => {
    assert(error instanceof SqlSyntaxError);
    assert(error instanceof SqlError);
    assert.equal(getSqlErrorCode(error), 'SYNTAX_ERROR');
    assert.equal(error.line, 2);
    assert.equal(error.column, 1);
    return true;
  });
  await assert.rejects(db.query('SELECT $1', {
    // @ts-expect-error Exercise invalid parameters from JavaScript callers.
    parameters: [new Date(0)],
  }), { sqlCode: 'INVALID_ARGUMENT' });
  const cases: readonly [string, SqlErrorCode][] = [
    ['SELECT * FROM missing', 'TABLE_NOT_FOUND'],
    ['SELECT missing FROM orders', 'COLUMN_NOT_FOUND'],
    ['SELECT $1', 'MISSING_PARAMETER'],
  ];
  for (const [sql, code] of cases) {
    await assert.rejects(db.explain(sql), (error) =>
      error instanceof SqlError && getSqlErrorCode(error) === code,
    );
  }
  const stream = await db.stream('SELECT 10 / (id - 1) FROM orders');
  await assert.rejects(Array.fromAsync(stream.rows), {
    sqlCode: 'DIVISION_BY_ZERO',
  });
  assert.equal(getSqlErrorCode({ sqlCode: 'TABLE_NOT_FOUND' }),
    'TABLE_NOT_FOUND');
  assert.equal(getSqlErrorCode({ icebergCode: 'CATALOG_NOT_FOUND' }),
    'CATALOG_NOT_FOUND');
  assert.equal(getSqlErrorCode({ deltaCode: 'INVALID_ARGUMENT' }),
    'INVALID_ARGUMENT');
  assert.equal(getSqlErrorCode({ cause: { sqlCode: 'TABLE_NOT_FOUND' } }),
    undefined);
  assert.equal(getSqlErrorCode({ sqlCode: 'ENOTFOUND' }), undefined);
  assert.equal(getSqlErrorCode(null), undefined);
  assert.equal(getSqlErrorCode('not an error'), undefined);
  const hostileError = new Proxy({}, {
    getOwnPropertyDescriptor() {
      throw new Error('unreadable error');
    },
  });
  assert.equal(getSqlErrorCode(hostileError), undefined);
});

test('query caps collection, closes the scan, and leaves streaming available', async () => {
  let closed = 0;
  const table = memorySource([{ name: 'n', type: 'integer' }],
    [[1], [2], [3]], 1);
  const limits = { maxCollectedRows: 2 };
  const db = new SqlSession({ limits }).register('numbers', {
    ...table,
    async *scan(request) {
      try {
        yield* table.scan(request);
      } finally {
        closed++;
      }
    },
  });
  limits.maxCollectedRows = 3;
  const sql = 'SELECT n FROM numbers';
  await assert.rejects(db.query(sql), (error) => {
    assert(error instanceof SqlLimitError);
    assert.equal(getSqlErrorCode(error), 'LIMIT_EXCEEDED');
    assert.equal(error.limitName, 'maxCollectedRows');
    assert.equal(error.limit, 2);
    assert.equal(error.actual, 3);
    return true;
  });
  assert.equal(closed, 1);
  assert.deepEqual((await db.query(`${sql} LIMIT 2`)).rows, [[1], [2]]);
  assert.deepEqual(await Array.fromAsync((await db.stream(sql)).rows),
    [[1], [2], [3]]);
  const empty = new SqlSession({ limits: { maxResultRows: 0 } });
  assert.deepEqual((await empty.query('SELECT 1 WHERE FALSE')).rows, []);
  await assert.rejects(empty.query('SELECT 1'), { limit: 0, actual: 1 });
  assert.throws(() => new SqlSession({ limits: { maxResultRows: Infinity } }),
    { sqlCode: 'INVALID_ARGUMENT' });
});

test('catalog handling preserves provider errors and cancellation reasons', async () => {
  const controller = new AbortController();
  const conflict = Object.assign(new Error('Unknown commit outcome'), {
    icebergCode: 'COMMIT_STATE_UNKNOWN', status: 409,
  });
  const reason = Object.assign(new Error('Stopped'), { status: 409 });
  const db = new SqlSession().attachCatalog('lake', {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      throw conflict;
    },
    async createTable(_id, _definition, options) {
      if (options?.signal) {
        controller.abort(reason);
        options.signal.throwIfAborted();
      }
      throw conflict;
    },
  });
  const sql = 'CREATE TABLE IF NOT EXISTS orders (id INT)';
  await assert.rejects(db.query('SELECT * FROM orders'),
    (error) => error === conflict);
  await assert.rejects(db.execute(sql), (error) =>
    error === conflict && getSqlErrorCode(error) === 'COMMIT_STATE_UNKNOWN');
  await assert.rejects(db.execute(sql, { signal: controller.signal }),
    (error) => error === reason);
});

test('CREATE TABLE IF NOT EXISTS skips a status-only conflict', async () => {
  const conflict = Object.assign(new Error('Table already exists'), {
    status: 409,
  });
  const db = new SqlSession().attachCatalog('lake', {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      throw new Error('Unexpected table load');
    },
    async createTable() {
      throw conflict;
    },
  });

  assert.deepEqual(
    await db.execute('CREATE TABLE IF NOT EXISTS orders (id INT)'),
    { kind: 'ddl', command: 'create-table', status: 'skipped' },
  );
});

test('projects, filters, and stops a parameterized streaming scan', async () => {
  const db = session();
  const sql = 'SELECT id FROM orders WHERE id > $1 LIMIT 2';
  const { rows } = await db.stream(sql, { parameters: [1] });
  const result: SqlRow[] = [];
  for await (const row of rows) {
    result.push(row);
  }
  assert.deepEqual(result, [[2], [3]]);
  assert.equal(
    (await db.explain(sql, { parameters: [1] })).operator,
    'Limit',
  );
});

test('yields during a join without a caller signal', async () => {
  const rows = Array.from({ length: 300 }, (_, id) => [id]);
  const db = new SqlSession()
    .register(
      'left_rows', memorySource([{ name: 'id', type: 'integer' }], rows),
    )
    .register(
      'right_rows', memorySource([{ name: 'id', type: 'integer' }], rows),
    );
  let yielded = false;
  const tick = new Promise<void>((resolve) => setImmediate(() => {
    yielded = true;
    resolve();
  }));
  const result = await db.query(
    'SELECT l.id FROM left_rows l JOIN right_rows r ON l.id + r.id = -1',
  );
  assert.deepEqual(result.rows, []);
  assert.equal(yielded, true);
  await tick;
});

test('yields while testing join candidates so aborts stay responsive', async () => {
  const rows = Array.from({ length: 4_000 }, (_, id) => [id]);
  const db = new SqlSession()
    .register(
      'left_rows',
      memorySource([{ name: 'id', type: 'integer' }], rows),
    )
    .register(
      'right_rows',
      memorySource([{ name: 'id', type: 'integer' }], rows),
    );
  const controller = new AbortController();
  const reason = new Error('join cancelled');
  const stream = await db.stream(
    'SELECT l.id FROM left_rows l JOIN right_rows r ' +
      'ON l.id + r.id = -1',
    { signal: controller.signal },
  );
  const start = performance.now();
  const timer = setTimeout(() => controller.abort(reason), 0);
  try {
    await assert.rejects(
      async () => {
        for await (const _row of stream.rows) {
          // No row can satisfy the join predicate.
        }
      },
      (error: unknown) => error === reason,
    );
  } finally {
    clearTimeout(timer);
  }
  assert.ok(
    performance.now() - start < 750,
    'join candidates should yield to the abort timer',
  );
});

test('plans and streams catalog tables using the same methods as registered tables', async () => {
  const controller = new AbortController();
  const options = { signal: controller.signal, parameters: [2n] };
  const sql = 'SELECT id FROM orders WHERE id >= $1';
  let scans = 0;
  const db = new SqlSession().attachCatalog('lake', {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable(id, settings) {
      assert.equal(id.name, 'orders');
      assert.equal(settings?.signal?.aborted, false);
      return {
        schema: { fields: [{ name: 'id', type: 'long' }] },
        async *scanColumns(
          settings: IcebergScanOptions,
        ): AsyncGenerator<IcebergColumnBatch, void, unknown> {
          scans++;
          assert.equal(settings.signal?.aborted, false);
          yield { rowCount: 2, columns: { id: [1n, 2n] } };
        },
      };
    },
  });

  assert.equal((await db.explain(sql, options)).operator, 'Project');
  const stream = await db.stream(sql, options);
  assert.deepEqual(
    stream.columns.map(({ name }) => name),
    ['id'],
  );
  assert.equal(scans, 0);
  assert.deepEqual(await Array.fromAsync(stream.rows), [[2n]]);
  assert.equal(scans, 1);

  const reason = new Error('Stopped');
  controller.abort(reason);
  await assert.rejects(
    db.explain(sql, options),
    (error) => error === reason,
  );
  await assert.rejects(db.stream(sql, options), (error) => error === reason);
});

test('cancels a queued write and still reports an in-flight commit', async () => {
  const started = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  const inFlight = new AbortController();
  const queued = new AbortController();
  const written: unknown[] = [];
  const table: IcebergMutationTable = {
    schema: { fields: [{ name: 'id', type: 'long' }] },
    async *scanColumns(): AsyncGenerator<
      IcebergColumnBatch,
      void,
      unknown
    > {},
    async append(rows: AsyncIterable<IcebergRow, void, unknown>) {
      for await (const row of rows) {
        written.push(row.id);
      }
      started.resolve();
      await commit.promise;
      return this;
    },
  };
  const db = new SqlSession().register(
    'orders',
    writableIcebergSource(table),
  );
  const first = db.execute('INSERT INTO orders VALUES (1)', {
    signal: inFlight.signal,
  });
  const second = db.execute('INSERT INTO orders VALUES (2)', {
    signal: queued.signal,
  });
  await started.promise;
  const reason = new Error('Stopped');
  queued.abort(reason);
  await assert.rejects(second, (error) => error === reason);

  inFlight.abort(reason);
  commit.resolve();
  const completed = await first;
  assert(completed.kind === 'write');
  assert.equal(completed.operation, 'append');
  assert.equal(completed.rowsWritten, 1n);
  await db.execute('INSERT INTO orders VALUES (3)');
  assert.deepEqual(written, [1n, 3n]);
});

test('aggregates exact decimals across a left join with null extension', async () => {
  const { rows } = await session().query(`
    SELECT o.id, count(i.order_id) AS n, sum(price) AS total
    FROM orders o LEFT JOIN items i ON o.id = i.order_id
    GROUP BY o.id ORDER BY o.id
  `);
  assert.deepEqual(rows, [
    [1, 2n, decimal('5.35')],
    [2, 1n, null],
    [3, 0n, null],
    [4, 1n, decimal('19.25')],
  ]);
});

test('evaluates a scalar aggregate and an anti join over correlated subqueries', async () => {
  const db = session();
  const { rows } = await db.query(
    '\n' +
      '    SELECT id FROM orders o\n' +
      '    WHERE (SELECT sum(price) FROM items i WHERE ' +
      'i.order_id = o.id) > 4.00\n' +
      '      AND NOT EXISTS (SELECT * FROM items i WHERE ' +
      'i.order_id = o.id AND i.price > 10.0)\n' +
      '  ',
  );
  assert.deepEqual(rows, [[1]]);
});

test('preserves unknown IN results when the subquery produces NULL', async () => {
  const { rows } = await session().query(
    'SELECT id, id NOT IN (SELECT order_id FROM items WHERE ' +
      'price IS NULL) AS result,\n' +
      '    id NOT IN (SELECT NULL FROM items) AS unknown FROM ' +
      'orders ORDER BY id',
  );
  assert.deepEqual(rows, [
    [1, true, null],
    [2, false, null],
    [3, true, null],
    [4, true, null],
  ]);
});

test('correlated EXISTS with inequality recognizes distinct witnesses and ignores NULL', async () => {
  const db = new SqlSession().register(
    'pairs',
    memorySource(
      [
        { name: 'k', type: 'integer' },
        { name: 'v', type: 'string' },
      ],
      [
        [1, 'a'],
        [1, 'b'],
        [1, null],
        [2, 'a'],
        [2, null],
      ],
    ),
  );
  const { rows } = await db.query(`SELECT p.k, p.v FROM pairs p
    WHERE EXISTS (SELECT * FROM pairs q WHERE q.k = p.k AND q.v <> p.v)
    ORDER BY p.k, p.v`);
  assert.deepEqual(rows, [
    [1, 'a'],
    [1, 'b'],
  ]);
});
