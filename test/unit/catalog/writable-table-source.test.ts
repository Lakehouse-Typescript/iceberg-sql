import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqlSession } from '../../../src/session/session.ts';
import {
  icebergWriteRows,
  writableIcebergSource,
} from '../../../src/iceberg/write/writable-table-source.ts';
import type {
  IcebergMutationTable,
} from '../../../src/iceberg/write/row-mutations.ts';
import type {
  IcebergRow,
} from '../../../src/iceberg/write/writable-table-source.ts';
import type {
  AppendRequest,
  Column,
  IcebergField,
  IcebergScanOptions,
} from '../../../src/table-source/source.ts';
import type {
  IcebergSnapshotMetadata,
} from '../../../src/iceberg/table-metadata.ts';
import type { SqlRow } from '../../../src/values/values.ts';
import type {
  ScanPredicate,
} from '../../../src/table-source/scan-predicate.ts';

type DetailedIcebergField = IcebergField & {
  readonly doc?: string;
  readonly 'initial-default'?: unknown;
};

const fields: readonly DetailedIcebergField[] = [
  {
    id: 1, name: 'id', type: 'long', doc: 'row identity',
    'initial-default': 0, 'write-default': 1,
  },
  { id: 2, name: 'label', type: 'string', 'write-default': null },
];

interface FixtureOptions {
  readonly partitionSpec?: IcebergSnapshotMetadata['partition-spec'];
}

function fixture(options: FixtureOptions = {}) {
  const calls: unknown[][] = [];
  const writes: IcebergRow[][] = [];
  const mutations: unknown[] = [];
  let schemaFields = [...fields];
  let metadataLocation = 'metadata-v1';
  const metadata: IcebergSnapshotMetadata = {
    'current-schema-id': 0,
    'current-snapshot-id': 1,
    snapshots: [{ 'snapshot-id': 1, summary: { 'total-records': '7' } }],
    ...(options.partitionSpec !== undefined && {
      'partition-spec': options.partitionSpec,
    }),
  };
  const table: IcebergMutationTable = {
    get schema() {
      return { 'schema-id': 0, fields: schemaFields };
    },
    get metadata() {
      return metadata;
    },
    get metadataLocation() {
      return metadataLocation;
    },
    exactColumnPredicates: true,
    async *scanColumns({ columns: requested }: IcebergScanOptions) {
      calls.push(['scan', requested]);
      const values: Readonly<Record<string, readonly unknown[]>> = {
        id: [42n],
        label: ['answer'],
      };
      yield {
        rowCount: 1,
        columns: Object.fromEntries(
          requested.map((name) => [name, values[name] ?? []]),
        ),
      };
    },
    async runLocalColumnPartitions<T>(
      scan: IcebergScanOptions,
      program: URL,
      input: unknown,
    ): Promise<readonly T[]> {
      calls.push(['partitions', scan, program, input]);
      return [];
    },
    async countRows(scan) {
      calls.push(['count', scan]);
      return 9n;
    },
    async *scanAppends(scan) {
      calls.push(['appends', scan]);
      yield { id: 42n };
    },
    async *scanChanges(scan) {
      calls.push(['changes', scan]);
      yield {
        row: { id: 42n },
        type: 'INSERT',
        snapshotId: 1n,
        ordinal: 0,
      };
    },
    async *scanMetadata(name, scan) {
      calls.push(['metadata', name, scan]);
      yield { snapshot_id: 1n, operation: 'append' };
    },
    async append(rows, appendOptions) {
      calls.push(['append', appendOptions]);
      const values = await Array.fromAsync(rows);
      writes.push(values);
      metadataLocation = `metadata-append-${writes.length}`;
      return table;
    },
    async replacePartitions(rows, replaceOptions) {
      calls.push(['replace', replaceOptions]);
      writes.push(await Array.fromAsync(rows));
      metadataLocation = 'metadata-replaced';
      return table;
    },
    async updateProperties(updates, removals, commandOptions) {
      calls.push(['properties', updates, removals, commandOptions]);
      metadataLocation = 'metadata-properties';
      return table;
    },
    async createRef(name, id, type, ifNotExists, commandOptions) {
      calls.push(['ref', name, id, type, ifNotExists, commandOptions]);
      return table;
    },
    async updateWhere(where, update, updateOptions) {
      mutations.push(update({ id: 42n, label: 'before' }));
      calls.push(['update', where, updateOptions]);
      return table;
    },
    async deleteWhere(where, deleteOptions) {
      calls.push(['delete', where, deleteOptions]);
      return table;
    },
    async updateSchema(edit) {
      const editor = {
        addColumn() {},
        renameColumn(name: string, next: string) {
          schemaFields = schemaFields.map((field) =>
            field.name === name ? { ...field, name: next } : field,
          );
        },
        deleteColumn(name: string) {
          schemaFields = schemaFields.filter((field) => field.name !== name);
        },
      };
      edit(editor);
      return table;
    },
    async removeOrphanFiles(options) {
      calls.push(['remove-orphans', options]);
      return {
        metadataLocation,
        candidates: ['orphan.parquet'],
        deleted: ['orphan.parquet'],
        skipped: [],
      };
    },
  };
  return { table, calls, writes, mutations };
}

async function* inputRows(
  rows: readonly SqlRow[],
): AsyncGenerator<SqlRow, void, unknown> {
  yield* rows;
}

test('forwards Iceberg reads, counts, ranges, metadata and table actions', async () => {
  const { table, calls, mutations } = fixture();
  const provider = writableIcebergSource(table, { estimatedRows: 20 });
  const statementSource = provider.snapshotForStatement?.();
  assert(statementSource);
  assert.equal(statementSource.columns.find(({ name }) => name === 'id')?.name,
    'id');
  const id = provider.columns.find(({ name }) => name === 'id');
  assert(id);
  assert.equal(provider.estimatedRows, 20);

  const scanned = await Array.fromAsync(provider.scan({ columns: [id] }));
  assert.equal(scanned[0]?.vectors[0]?.get(0), 42n);
  assert.equal(await provider.countRows?.({}), 9n);

  const where: ScanPredicate = {
    op: 'and',
    predicates: [
      { op: 'eq', column: ['id'], value: 42n },
      { op: 'gt', column: ['id'], value: 0n },
    ],
  };
  assert.equal(await provider.countRows?.({ where }), 0n);
  assert.equal(calls.at(-1)?.[0], 'partitions');

  const historical = provider.atSnapshot?.({ snapshotId: 1n });
  assert(historical);
  await Array.fromAsync(historical.scan({ columns: [id] }));
  assert.deepEqual(calls.find(([kind]) => kind === 'scan')?.[1], ['id']);

  const range = provider.snapshotRange?.('changes', {
    fromSnapshotExclusive: 1n,
    toSnapshot: 1n,
  });
  assert(range);
  const changeColumns = range.columns.filter(({ name }) =>
    name === 'id' || name === '_change_type'
  );
  const changes = await Array.fromAsync(range.scan({ columns: changeColumns }));
  assert.equal(changes[0]?.vectors[1]?.get(0), 'INSERT');

  const snapshots = provider.metadataTable?.('snapshots');
  assert(snapshots);
  const snapshotId = snapshots.columns.find(
    ({ name }) => name === 'snapshot_id',
  );
  assert(snapshotId);
  const metadata = await Array.fromAsync(
    snapshots.scan({ columns: [snapshotId] }),
  );
  assert.equal(metadata[0]?.vectors[0]?.get(0), 1n);

  const skipped = await provider.manage?.({
    type: 'create-ref', name: 'stable', ref: 'branch', ifNotExists: true,
  }, []);
  assert.deepEqual(skipped, {
    status: 'skipped', metadataLocation: 'metadata-v1',
  });
  const applied = await provider.manage?.({
    type: 'set-properties', properties: { owner: 'analytics' },
  }, []);
  assert.deepEqual(applied, {
    status: 'applied', metadataLocation: 'metadata-properties',
  });
  assert.equal(provider.estimatedRows, 7);

  const cleanup = await provider.manage?.({
    type: 'remove-orphan-files',
    options: { dryRun: true },
  }, []);
  assert.deepEqual(cleanup, {
    status: 'applied',
    metadataLocation: 'metadata-properties',
    orphanFileCleanup: {
      metadataLocation: 'metadata-properties',
      candidates: ['orphan.parquet'],
      deleted: ['orphan.parquet'],
      skipped: [],
    },
  });
  assert.equal(provider.columns.find(({ name }) => name === 'id')?.name, 'id');
  assert.deepEqual(calls.at(-1), [
    'remove-orphans', { dryRun: true, signal: undefined },
  ]);

  const mutable = writableIcebergSource(table, { estimatedRows: 20 });
  const mutate = mutable.mutate;
  assert(mutate);
  const mutationWhere: ScanPredicate = {
    op: 'eq', column: ['id'], value: 42n,
  };
  const updateResult = await mutate({
    type: 'update',
    where: mutationWhere,
    update: () => ({ label: 'after' }),
  });
  assert.equal(updateResult.rowsAffected, 9n);
  assert.deepEqual(mutations, [{ label: 'after' }]);
  assert.equal(mutable.estimatedRows, 20);
  const runtimeResult = await mutate({
    type: 'update',
    where: {
      op: 'runtime',
      evaluate(row) {
        const values: unknown[] = Array.isArray(row) ? row : [];
        return values[0] === 42n;
      },
    },
    update: () => ({ label: 'runtime' }),
  });
  assert.equal(runtimeResult.rowsAffected, 1n);
  const deleteResult = await mutate({ type: 'delete', where: mutationWhere });
  assert.equal(deleteResult.rowsAffected, 9n);
  assert.equal(mutable.estimatedRows, 7);
});

test('counts filtered scans when native mutation counts are unavailable', async () => {
  const { table, calls } = fixture();
  Reflect.deleteProperty(table, 'countRows');
  const scanRequests: IcebergScanOptions[] = [];
  table.scanColumns = async function* (options) {
    scanRequests.push(options);
    yield {
      rowCount: 2,
      columns: { id: [42n, 42n], label: ['answer', 'answer'] },
    };
  };

  const mutate = writableIcebergSource(table).mutate;
  assert(mutate);
  const where: ScanPredicate = {
    op: 'eq', column: ['id'], value: 42n,
  };
  const result = await mutate({ type: 'delete', where });

  assert.equal(result.rowsAffected, 2n);
  assert.deepEqual(scanRequests[0], {
    signal: undefined,
    columns: ['id', 'label'],
    where,
  });
  assert.deepEqual(calls.find(([kind]) => kind === 'delete'), [
    'delete', where, { signal: undefined },
  ]);
});

test('reuses constant scalar updates after the first matching row', async () => {
  const { table } = fixture();
  let evaluations = 0;
  table.updateWhere = async (_where, update) => {
    const first = update({ id: 1n, label: 'first' });
    first.label = 'changed';
    assert.deepEqual(update({ id: 2n, label: 'second' }), { label: 'next' });
    return table;
  };
  const mutate = writableIcebergSource(table).mutate;
  assert(mutate);
  await mutate({
    type: 'update',
    where: { op: 'eq', column: ['id'], value: 1n },
    constant: true,
    update(row) {
      assert.deepEqual(row, []);
      evaluations++;
      return { label: 'next' };
    },
  });
  assert.equal(evaluations, 1);
});

test('counts DELETE rows with a predicate resolved after binding', async () => {
  const { table, calls } = fixture();
  const mutate = writableIcebergSource(table).mutate;
  assert(mutate);
  const runtimeWhere: ScanPredicate = {
    op: 'runtime', evaluate: () => true,
  };
  const boundWhere: ScanPredicate = {
    op: 'eq', column: ['id'], value: 42n,
  };
  const result = await mutate({
    type: 'delete',
    where: runtimeWhere,
    prepare: async () => {},
    whereAfterBind: () => boundWhere,
  });

  assert.equal(result.rowsAffected, 9n);
  assert.deepEqual(calls.find(([kind]) => kind === 'count'), [
    'count', { signal: undefined, where: boundWhere },
  ]);
  assert.deepEqual(calls.find(([kind]) => kind === 'delete'), [
    'delete', boundWhere, { signal: undefined },
  ]);
});

test('excludes nonmatching rows from runtime DELETE counts', async () => {
  const { table } = fixture();
  table.scanColumns = async function* () {
    yield {
      rowCount: 2,
      columns: { id: [42n, 7n], label: ['answer', 'other'] },
    };
  };
  const mutate = writableIcebergSource(table).mutate;
  assert(mutate);

  const result = await mutate({
    type: 'delete',
    where: {
      op: 'runtime',
      evaluate: (row) => Array.isArray(row) && row[0] === 42n,
    },
  });

  assert.equal(result.rowsAffected, 1n);
});

test('appends and replaces rows while tracking estimates and metadata', async () => {
  const { table, writes } = fixture({
    partitionSpec: [{ 'source-id': 1, name: 'id', transform: 'identity' }],
  });
  const provider = writableIcebergSource(table, { estimatedRows: 10 });
  const columns: readonly Column[] = [
    { name: 'id', type: 'bigint' },
    { name: 'label', type: 'string' },
  ];
  const append = provider.append;
  assert(append);
  const appended = await append({
    columns,
    rows: inputRows([[1n, 'one'], [2n, 'two']]),
  });
  assert.deepEqual(appended, {
    rowsWritten: 2n, metadataLocation: 'metadata-append-1',
  });
  assert.deepEqual(writes[0], [
    { id: 1n, label: 'one' }, { id: 2n, label: 'two' },
  ]);
  assert.equal(provider.estimatedRows, 12);
  await assert.rejects(append({
    columns: [{ name: 'missing', type: 'bigint' }],
    rows: inputRows([[3n]]),
  }), { sqlCode: 'COLUMN_NOT_FOUND' });

  const replacePartitions = provider.replacePartitions;
  assert(replacePartitions);
  const replaced = await replacePartitions({
    columns: [{ name: 'id', type: 'bigint' }],
    rows: inputRows([[9n]]),
  });
  assert.deepEqual(replaced, {
    rowsWritten: 1n, metadataLocation: 'metadata-replaced',
  });
  assert.deepEqual(writes[1], [{ id: 9n }]);
  assert.equal(provider.estimatedRows, 7);

  const unpartitioned = writableIcebergSource(
    fixture({ partitionSpec: [] }).table,
  );
  const replaceUnpartitioned = unpartitioned.replacePartitions;
  assert(replaceUnpartitioned);
  await assert.rejects(replaceUnpartitioned({
    columns: [{ name: 'id', type: 'bigint' }],
    rows: inputRows([[1n]]),
  }), { sqlCode: 'INVALID_OPERATION' });

  const unsupported = fixture();
  const replace = unsupported.table.replacePartitions;
  assert(replace);
  let canReplace = true;
  Object.defineProperty(unsupported.table, 'replacePartitions', {
    configurable: true,
    get: () => canReplace ? replace : undefined,
  });
  const queuedProvider = writableIcebergSource(unsupported.table);
  canReplace = false;
  const queuedReplace = queuedProvider.replacePartitions;
  assert(queuedReplace);
  await assert.rejects(queuedReplace({
    columns: [{ name: 'id', type: 'bigint' }],
    rows: inputRows([[3n]]),
  }), { sqlCode: 'UNSUPPORTED_FEATURE' });
});

test('keeps row estimates on the main ref when writing to a branch', async () => {
  const { table, calls } = fixture();
  const provider = writableIcebergSource(table, { estimatedRows: 10 });
  const append = provider.append;
  assert(append);
  await append({
    columns: [{ name: 'id', type: 'bigint' }],
    rows: inputRows([[1n]]),
    branch: 'feature',
  });
  assert.deepEqual(calls[0], [
    'append', { signal: undefined, branch: 'feature' },
  ]);
  assert.equal(provider.estimatedRows, 10);

  const mutate = provider.mutate;
  assert(mutate);
  const result = await mutate({
    type: 'delete',
    where: { op: 'eq', column: ['id'], value: 42n },
    branch: 'feature',
  });
  assert.equal(result.rowsAffected, 9n);
  assert.deepEqual(calls[1], ['count', {
    signal: undefined,
    ref: 'feature',
    where: { op: 'eq', column: ['id'], value: 42n },
  }]);
  assert.deepEqual(calls[2], [
    'delete', { op: 'eq', column: ['id'], value: 42n },
    { signal: undefined, branch: 'feature' },
  ]);
  assert.equal(provider.estimatedRows, 10);
});

test('validates partition writes and forwards optional Iceberg capabilities', async () => {
  const partitionSpec = [{
    'source-id': 1,
    name: 'id',
    transform: 'identity',
  }];
  const { table, calls } = fixture({ partitionSpec });
  const provider = writableIcebergSource(table);
  const replacePartitions = provider.replacePartitions;
  assert(replacePartitions);
  await replacePartitions({
    columns: [{ name: 'id', type: 'bigint' }],
    rows: inputRows([[1n]]),
    partitionSpecColumns: ['id'],
  });
  assert.deepEqual(calls[0], ['replace', { signal: undefined }]);

  const filter: ScanPredicate = {
    op: 'eq', column: ['id'], value: 1n,
  };
  await replacePartitions({
    columns: [{ name: 'id', type: 'bigint' }],
    rows: inputRows([[1n]]),
    overwriteByRowFilter: filter,
    staticPartitionColumns: ['id'],
  });
  assert.deepEqual(calls[1], ['replace', {
    signal: undefined,
    overwriteByRowFilter: filter,
  }]);

  const sourceIds = fixture({
    partitionSpec: [{
      'source-ids': [1],
      name: 'id',
      transform: 'identity',
    }],
  });
  const sourceIdsProvider = writableIcebergSource(sourceIds.table);
  await sourceIdsProvider.replacePartitions?.({
    columns: [{ name: 'id', type: 'bigint' }],
    rows: inputRows([[1n]]),
    partitionSpecColumns: ['id'],
  });

  const invalidColumn = fixture({ partitionSpec });
  const invalidColumnProvider = writableIcebergSource(invalidColumn.table);
  const replaceInvalidColumn = invalidColumnProvider.replacePartitions;
  assert(replaceInvalidColumn);
  await assert.rejects(replaceInvalidColumn({
    columns: [{ name: 'id', type: 'bigint' }],
    rows: inputRows([[1n]]),
    partitionSpecColumns: ['label'],
  }), { sqlCode: 'INVALID_ARGUMENT', message: /not a partition source/ });

  const noMetadata = fixture();
  Reflect.deleteProperty(noMetadata.table, 'metadata');
  const noMetadataProvider = writableIcebergSource(noMetadata.table);
  const replaceWithoutMetadata = noMetadataProvider.replacePartitions;
  assert(replaceWithoutMetadata);
  await assert.rejects(replaceWithoutMetadata({
    columns: [{ name: 'id', type: 'bigint' }],
    rows: inputRows([[1n]]),
    partitionSpecColumns: ['id'],
  }), { sqlCode: 'INVALID_OPERATION' });

  await assert.rejects(replacePartitions({
    columns: [{ name: 'id', type: 'bigint' }],
    rows: inputRows([[1n]]),
    overwriteByRowFilter: filter,
  }), { sqlCode: 'INVALID_OPERATION' });

  const noAppend = fixture();
  Object.defineProperty(noAppend.table, 'append', {
    configurable: true,
    get: () => undefined,
  });
  const noAppendProvider = writableIcebergSource(noAppend.table);
  const append = noAppendProvider.append;
  assert(append);
  await assert.rejects(append({
    columns: [{ name: 'id', type: 'bigint' }],
    rows: inputRows([[1n]]),
  }), { sqlCode: 'UNSUPPORTED_FEATURE' });

  const stableLocation = fixture();
  stableLocation.table.createRef = async () => ({
    ...stableLocation.table,
  });
  const stableProvider = writableIcebergSource(stableLocation.table);
  const result = await stableProvider.manage?.({
    type: 'create-ref', name: 'existing', ref: 'branch', ifNotExists: true,
  }, []);
  assert.deepEqual(result, {
    status: 'skipped', metadataLocation: 'metadata-v1',
  });
});

test('rebinds projected columns after a schema change action', async () => {
  function tableWith(fields: readonly IcebergField[]): IcebergMutationTable {
    const table: IcebergMutationTable = {
      schema: { 'schema-id': fields[0]?.id ?? 0, fields },
      async *scanColumns() {},
      async append() {
        return table;
      },
      async updateSchema(edit) {
        let nextFields = [...fields];
        edit({
          addColumn() {},
          renameColumn(name, next) {
            nextFields = nextFields.map((field) =>
              field.name === name ? { ...field, name: next } : field,
            );
          },
          deleteColumn(name) {
            nextFields = nextFields.filter((field) => field.name !== name);
          },
        });
        return tableWith(nextFields);
      },
    };
    return table;
  }

  const sourceFields: readonly IcebergField[] = [
    { id: 1, name: 'id', type: 'long' },
    { id: 2, name: 'label', type: 'string' },
  ];
  const selected = sourceFields[0];
  assert(selected);
  const provider = writableIcebergSource(tableWith(sourceFields), {
    fields: [selected],
  });
  await provider.manage?.({
    type: 'rename-column', column: 'id', name: 'renamed_id',
  }, []);
  assert.deepEqual(
    provider.columns.filter(({ hidden }) => !hidden).map(({ name }) => name),
    ['renamed_id'],
  );
});

test('validates write rows and rejects a queued write after schema changes', async () => {
  const field = fields[0];
  assert(field);
  const rows = icebergWriteRows(inputRows([[1n, 'extra']]), [field]);
  await assert.rejects(Array.fromAsync(rows), {
    sqlCode: 'INVALID_ARGUMENT',
    message: /differ from the target column count/,
  });
  const invalid = icebergWriteRows(inputRows([['wrong']]), [field]);
  await assert.rejects(Array.fromAsync(invalid), {
    sqlCode: 'INVALID_ARGUMENT', message: /INSERT field id at row 1/,
  });
  const nonErrorRow: SqlRow = [];
  Object.defineProperty(nonErrorRow, '0', {
    get() { throw 'non-Error write failure'; },
  });
  await assert.rejects(
    Array.fromAsync(icebergWriteRows(inputRows([nonErrorRow]), [field])),
    { sqlCode: 'INVALID_ARGUMENT', message: /non-Error write failure/ },
  );
  assert.deepEqual(await Array.fromAsync(icebergWriteRows(
    inputRows([[1n]]),
    [field],
    new AbortController().signal,
    [{ name: 'id', type: 'bigint' }],
  )), [{ id: 1n }]);

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let changed = false;
  let schemaFields = [...fields];
  const table: IcebergMutationTable = {
    get schema() {
      return { 'schema-id': Number(changed), fields: schemaFields };
    },
    async *scanColumns() {},
    async append(rowsToWrite) {
      await Array.fromAsync(rowsToWrite);
      if (!changed) {
        started.resolve();
        await release.promise;
        changed = true;
        schemaFields = [{ ...field, name: 'renamed_id' }];
      }
      return table;
    },
  };
  const provider = writableIcebergSource(table);
  const append = provider.append;
  assert(append);
  const request: AppendRequest = {
    columns: [{ name: 'id', type: 'bigint' }],
    rows: inputRows([[1n]]),
  };
  const first = append(request);
  await started.promise;
  const queued = append(request);
  const queuedController = new AbortController();
  const queuedReason = new Error('cancel queued write');
  const cancelledQueued = append({
    ...request,
    signal: queuedController.signal,
  });
  queuedController.abort(queuedReason);
  await assert.rejects(cancelledQueued, (error) => error === queuedReason);
  release.resolve();
  await first;
  await assert.rejects(queued, {
    sqlCode: 'INVALID_OPERATION',
    message: /schema changed while the write was queued/,
  });

  const stopped = new Error('already cancelled');
  const controller = new AbortController();
  controller.abort(stopped);
  await assert.rejects(append({
    ...request, signal: controller.signal,
  }), (error) => error === stopped);
});

test('returns exact mutation counts and committed Iceberg snapshot IDs', async () => {
  let snapshotId = 1n;
  let metadataLocation = 'metadata-v1';
  const metadata: IcebergSnapshotMetadata = {
    'current-schema-id': 0,
    'current-snapshot-id': 1n,
    snapshots: [{ 'snapshot-id': 1n }],
  };
  const table: IcebergMutationTable = {
    schema: { 'schema-id': 0, fields },
    get metadata() {
      return { ...metadata, 'current-snapshot-id': snapshotId };
    },
    get metadataLocation() {
      return metadataLocation;
    },
    exactColumnPredicates: true,
    async *scanColumns({ columns: requested }) {
      yield {
        rowCount: 2,
        columns: Object.fromEntries(requested.map((name) => [
          name,
          name === 'id' ? [42n, 7n] : ['answer', 'other'],
        ])),
      };
    },
    async countRows() {
      return 1n;
    },
    async updateWhere() {
      snapshotId = 2n;
      metadataLocation = 'metadata-v2';
      return table;
    },
    async deleteWhere() {
      snapshotId = 3n;
      metadataLocation = 'metadata-v3';
      return table;
    },
    async append(rows) {
      await Array.fromAsync(rows);
      snapshotId = 4n;
      metadataLocation = 'metadata-v4';
      return table;
    },
  };
  const provider = writableIcebergSource(table);
  const mutate = provider.mutate;
  assert(mutate);

  assert.deepEqual(await mutate({
    type: 'update',
    where: { op: 'eq', column: ['id'], value: 42n },
    update: () => ({ label: 'updated' }),
  }), {
    rowsAffected: 1n,
    snapshotId: 2n,
    metadataLocation: 'metadata-v2',
  });
  assert.deepEqual(await mutate({
    type: 'delete',
    where: {
      op: 'runtime',
      evaluate(row) {
        const values: unknown[] = Array.isArray(row) ? row : [];
        return values[0] === 7n;
      },
    },
  }), {
    rowsAffected: 1n,
    snapshotId: 3n,
    metadataLocation: 'metadata-v3',
  });
  const append = provider.append;
  assert(append);
  assert.deepEqual(await append({
    columns: [
      { name: 'id', type: 'bigint' },
      { name: 'label', type: 'string' },
    ],
    rows: inputRows([[9n, 'new']]),
  }), {
    rowsWritten: 1n,
    snapshotId: 4n,
    metadataLocation: 'metadata-v4',
  });
});

test('INSERT preserves special column names as own properties', async () => {
  const rows = icebergWriteRows(inputRows([[1n, 'a'], [2n, 'b']]), [
    { name: '__proto__', type: 'long' },
    { name: 'constructor', type: 'string' },
  ]);
  assert.deepEqual(await Array.fromAsync(rows), [
    { ['__proto__']: 1n, constructor: 'a' },
    { ['__proto__']: 2n, constructor: 'b' },
  ]);
  assert.equal(rows.count, 2n);
});

test('skip mutation counts and preserve native writes', async () => {
  const { table, calls } = fixture();
  const { mutate } = writableIcebergSource(table, {
    countMutationRows: false,
  });
  assert(mutate);
  const where: ScanPredicate = { op: 'eq', column: ['id'], value: 42n };
  const updated = await mutate({
    type: 'update', where, update: () => ({ label: 'new' }),
  });
  const deleted = await mutate({ type: 'delete', where });
  assert.equal('rowsAffected' in updated, false);
  assert.equal('rowsAffected' in deleted, false);
  assert.equal(deleted.metadataLocation, table.metadataLocation);
  assert.deepEqual(calls.map(([kind]) => kind), ['update', 'delete']);
});

test('native DELETE receives only caller cancellation signals', async () => {
  const { table, calls } = fixture();
  const db = new SqlSession().register('items', writableIcebergSource(table));
  const sql = 'DELETE FROM items WHERE id = 42';
  await db.execute(sql);
  assert.deepEqual(calls.at(-1)?.[2], { signal: undefined });
  const controller = new AbortController();
  let observed = false;
  table.deleteWhere = async (_, options) => {
    const signal = options?.signal;
    assert(signal);
    controller.abort();
    observed = signal.aborted;
    signal.throwIfAborted();
    return table;
  };
  await assert.rejects(db.execute(sql, { signal: controller.signal }), {
    name: 'AbortError',
  });
  assert(observed);
});

test('DELETE delegates nullable comparisons and timestamp day bounds to Iceberg', async () => {
  const { table, calls } = fixture();
  const timestamp: IcebergField = { name: 'ts', type: 'timestamp' };
  const events = {
    ...table,
    schema: { ...table.schema, fields: [
      ...fields,
      { id: 3, ...timestamp },
    ] },
  };
  const column = ['label'];
  const unequal = { op: 'and', predicates: [
    { op: 'not-null', column }, { op: 'neq', column, value: 'JP' },
  ] };
  const cases: [string, object][] = [
    ["label <> 'JP'", unequal],
    ["NOT (label = 'JP')", unequal],
    ['label IS NULL', { op: 'is-null', column }],
    ["label IN ('JP', NULL)", { op: 'in', column, values: ['JP'] }],
    ["CAST(ts AS DATE) = DATE '1969-12-31'", { op: 'and', predicates: [
      { op: 'gte', column: ['ts'], value: -86_400_000_000n },
      { op: 'lt', column: ['ts'], value: 0n },
    ] }],
  ];
  for (const [condition, expected] of cases) {
    calls.length = 0;
    const session = new SqlSession().register('events',
      writableIcebergSource(events));
    await session.execute('DELETE FROM events WHERE ' + condition);
    assert.deepEqual(calls.filter(([op]) => op === 'delete').map(
      call => call[1]), [expected], condition
    );
    const counts = calls.filter(([op]) => op === 'count');
    assert.equal(counts.length, 1);
    const count = counts[0];
    assert.ok(count);
    const options = count[1];
    assert(options && typeof options === 'object' && 'where' in options);
    assert.deepEqual(options.where, expected);
    assert.equal(calls.some(([op]) => op === 'scan'), false);
  }
});

test('native counted DELETE returns the committed count without a pre-scan', async () => {
  const { table, calls } = fixture();
  const counted = {
    ...table,
    async deleteWhereWithCount(where: unknown, options?: { branch?: string }) {
      calls.push(['counted', where, options?.branch]);
      return { table, rowsAffected: 7n };
    },
  };
  const where: ScanPredicate = { op: 'eq', column: ['id'], value: 42n };
  const { mutate } = writableIcebergSource(counted);
  assert(mutate);
  const result = await mutate({ type: 'delete', where, branch: 'draft' });
  assert.equal(result.rowsAffected, 7n);
  assert.deepEqual(calls, [['counted', where, 'draft']]);
  const direct = writableIcebergSource(counted, { countMutationRows: false });
  assert(direct.mutate);
  await direct.mutate({ type: 'delete', where });
  assert.deepEqual(calls.map(([op]) => op), ['counted', 'delete']);
});

test('counted-only writers expose DELETE and preserve zero affected rows', async () => {
  const { table, calls } = fixture();
  delete table.deleteWhere;
  delete table.updateWhere;
  table.deleteWhereWithCount = async () => {
    calls.push(['counted']);
    return { table, rowsAffected: 0n };
  };
  const session = new SqlSession().register('events',
    writableIcebergSource(table));
  const result = await session.execute('DELETE FROM events WHERE id = 42');
  assert.equal('rowsAffected' in result && result.rowsAffected, 0n);
  assert.deepEqual(calls, [['counted']]);
});

test('bound UPDATE values skip target decoding and remain scoped to each execution', async () => {
  const { table } = fixture();
  const values: unknown[] = [];
  table.updateWhere = async (_where, update) => {
    const row =
      { get id(): never { throw new Error('Decoded unused target'); } };
    const first = update(row);
    values.push(first.label);
    first.label = 'writer mutation';
    values.push(update(row).label);
    return table;
  };
  const session = new SqlSession().register('events',
    writableIcebergSource(table));
  for (const label of ['first', 'second']) {
    await session.execute('UPDATE events SET label = $1 WHERE id = 42', {
      parameters: [label],
    });
  }
  assert.deepEqual(values, ['first', 'first', 'second', 'second']);
});

test('INSERT SELECT reads projected vectors only as the writer consumes rows', async () => {
  const { table } = fixture();
  let reads = 0;
  let scans = 0;
  const written: IcebergRow[] = [];
  table.append = async (rows) => {
    for await (const row of rows) {
      written.push(row);
      assert.equal(reads, written.length);
    }
    return table;
  };
  const session = new SqlSession().register('events',
    writableIcebergSource(table))
    .register('incoming', {
      columns: [{ name: 'id', type: 'bigint' }],
      async *scan() {
        scans++;
        for (const start of [0, 3]) {
          yield {
            rowCount: 3,
            vectors:
              [{ get(index) { reads++; return BigInt(start + index); } }],
          };
        }
      },
    });
  await session.execute('INSERT INTO events (id) SELECT id FROM incoming');
  assert.equal(scans, 1);
  assert.deepEqual(written,
    Array.from({ length: 6 }, (_, i) => ({ id: BigInt(i) })));
});
