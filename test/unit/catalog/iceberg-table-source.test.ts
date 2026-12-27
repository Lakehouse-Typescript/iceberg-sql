import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  IcebergColumnBatch,
  IcebergField,
  IcebergScanOptions,
  IcebergScanTable,
  ScanRequest,
  ScanTelemetry,
} from '../../../src/table-source/source.ts';
import {
  icebergSource,
  icebergSourceFields,
  partitionColumnSource,
} from '../../../src/iceberg/scan/table-source.ts';
import { metadataScanTable } from
  '../../../src/iceberg/scan/metadata-table-source.ts';
import { loadPartitionProgram } from '../../helpers/fixture-values.ts';
import { decimal } from '../../../src/values/values.ts';
import { timestamp } from '../../../src/values/timestamp.ts';
import { memoryEstimateBytes } from '../../../src/runtime/memory-estimates.ts';

test('estimates fixed-width retained columns from the snapshot row count', () => {
  const table: IcebergScanTable = {
    schema: { fields: [
      { name: 'id', type: 'long' }, { name: 'flag', type: 'boolean' },
      { name: 'score', type: 'double' }, { name: 'day', type: 'date' },
      { name: 'label', type: 'string' },
    ] },
    scanColumns() { throw new Error('Unexpected scan'); },
  };
  const slot = memoryEstimateBytes.valueSlot;
  assert.deepEqual(icebergSource(table,
    { estimatedRows: 10 }).estimatedColumnBytes?.slice(0, 5), [
    10 * (slot + memoryEstimateBytes.bigintBase + 8), 10 * slot,
    10 * (slot + memoryEstimateBytes.number),
      10 * (slot + memoryEstimateBytes.container),
    undefined,
  ]);
  assert.equal(icebergSource(table).estimatedColumnBytes, undefined);
  assert.deepEqual(icebergSource(table,
    { estimatedRows: 0 }).estimatedColumnBytes?.slice(0, 5), [0, 0, 0, 0, 0]);
  assert.equal(icebergSource(table,
    { estimatedRows: -1 }).estimatedColumnBytes, undefined);
});

test('resolves schema fields', () => {
  const fields: readonly IcebergField[] = [{ name: 'id', type: 'int' }];

  const table: IcebergScanTable = {
    schema: { fields },
    async *scanColumns() {},
  };
  assert.equal(icebergSourceFields(table), fields);
  const withoutSchema: IcebergScanTable = {
    async *scanColumns() {},
  };
  assert.equal(icebergSourceFields(withoutSchema, fields), fields);
  assert.throws(() => icebergSourceFields(withoutSchema), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Provide fields for an Iceberg table without a schema',
  });
});

test('scans the Iceberg properties metadata table by requested columns', async () => {
  const table: IcebergScanTable = {
    metadata: {
      properties: { owner: 'analytics', warehouse: 's3://lake' },
    },
    async *scanColumns() {},
  };
  const properties = metadataScanTable(table, 'properties');
  assert(properties);
  assert.deepEqual(properties.schema?.fields, [
    { name: 'key', type: 'string' },
    { name: 'value', type: 'string' },
  ]);
  const batches: IcebergColumnBatch[] = [];
  for await (const batch of properties.scanColumns({
    columns: ['value', 'key'],
  })) {
    batches.push(batch);
  }
  assert.deepEqual(batches, [{
    rowCount: 2,
    columns: {
      value: ['analytics', 's3://lake'],
      key: ['owner', 'warehouse'],
    },
  }]);

  const empty = metadataScanTable({ async *scanColumns() {} }, 'properties');
  assert(empty);
  const emptyBatches: IcebergColumnBatch[] = [];
  for await (const batch of empty.scanColumns({ columns: ['key', 'value'] })) {
    emptyBatches.push(batch);
  }
  assert.deepEqual(emptyBatches, []);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    Array.fromAsync(properties.scanColumns({
      columns: ['key'], signal: controller.signal,
    })),
    { name: 'AbortError' },
  );
});

test('builds a provider from collected Iceberg partition columns', async () => {
  const batches = (async function* () {
    yield { rowCount: 1, columns: { id: [4] } };
  })();
  const source = partitionColumnSource([
    { name: 'id', type: 'integer', icebergType: 'int' },
  ], batches);
  const [batch] = await Array.fromAsync(source.scan({
    columns: source.columns,
  }));
  assert.equal(batch?.rowCount, 1);
  assert.equal(batch?.vectors[0]?.get(0), 4);

  assert.throws(() => partitionColumnSource([
    { name: 'missing_type', type: 'integer' },
  ], batches), {
    sqlCode: 'INTERNAL_ERROR',
    message: 'Missing Iceberg type for missing_type',
  });
});

test('collects selective batches using the Iceberg partition runner', async () => {
  const fields: readonly IcebergField[] = [
    { name: 'id', type: 'int', distinctValues: 100 },
  ];
  const collected: IcebergColumnBatch[] = [
    { rowCount: 1, columns: { id: [11] } },
  ];
  let collectedOptions: unknown;
  let scanned = false;
  const table: IcebergScanTable = {
    schema: { fields },
    async *scanColumns() {
      scanned = true;
      yield { rowCount: 1, columns: { id: [0] } };
    },
    async runLocalColumnPartitions<T>(
      options: IcebergScanOptions,
      program: URL,
      input: unknown,
    ) {
      collectedOptions = [options, input];
      const run = await loadPartitionProgram<T>(program);
      async function* batches() {
        yield* collected;
      }
      return [await run(batches(), input)];
    },
  };
  const source = icebergSource(table, { estimatedRows: 10 });
  const id = source.columns.find(({ name }) => name === 'id');
  assert.ok(id);
  const [batch] = await Array.fromAsync(source.scan({
    columns: [id],
    where: { op: 'eq', column: ['id'], value: 1 },
    collectPartitions: true,
  }));

  assert.equal(batch?.vectors[0]?.get(0), 11);
  assert.equal(scanned, false);
  assert.equal(Array.isArray(collectedOptions), true);
});

test('scans nested values and exposes decimal and nanosecond vectors', async () => {
  const options: IcebergScanOptions[] = [];
  const fields: readonly IcebergField[] = [
    { id: 1, name: 'amount', type: 'decimal(9,2)' },
    { id: 2, name: 'created', type: 'timestamp_ns' },
    {
      id: 3,
      name: 'payload',
      type: {
        type: 'struct',
        fields: [{ id: 4, name: 'count', type: 'long' }],
      },
    },
  ];
  const table: IcebergScanTable = {
    exactColumnPredicates: true,
    schema: { fields },
    async *scanColumns(request) {
      options.push(request);
      yield {
        rowCount: 2,
        columns: {
          amount: ['1.20', '2.30'],
          created: [100n, 200n],
          payload: [{ count: 7 }, { count: 8 }],
        },
      };
    },
    async *scanMetadata(name) {
      assert.equal(name, 'snapshots');
      yield { snapshot_id: 12n };
    },
  };
  const source = icebergSource(table, { estimatedRows: 2 });
  assert.equal(source.exposesDecimalCoefficients, true);
  const columns = fields.map(({ name }) => {
    const column = source.columns.find((candidate) => candidate.name === name);
    assert(column);
    return column;
  });
  const telemetry: ScanTelemetry = {
    readObserver() {},
    dataFileObserver() {},
    metricsReporter() {},
  };
  const [batch] = await Array.fromAsync(source.scan({ columns, telemetry }));
  assert.equal(batch?.vectors[0]?.decimalCoefficient?.(0), 120n);
  assert.deepEqual(batch?.vectors[0]?.get(1), decimal('2.30'));
  assert.deepEqual(batch?.vectors[1]?.get(0), timestamp(100n));
  assert.deepEqual(batch?.vectors[2]?.get(1), {
    kind: 'struct', fields: { count: 8n },
  });
  assert.deepEqual(options[0]?.columns, ['amount', 'created', 'payload']);
  assert.equal(options[0]?.decimalRepresentation, 'coefficient');
  assert.equal(options[0]?.readObserver, telemetry.readObserver);

  const snapshots = source.metadataTable?.('snapshots');
  assert(snapshots);
  assert.equal(snapshots.supportsPredicatePushdown, false);
  const snapshotId = snapshots.columns.find(
    ({ name }) => name === 'snapshot_id',
  );
  assert(snapshotId);
  const [metadataBatch] = await Array.fromAsync(snapshots.scan({
    columns: [snapshotId],
  }));
  assert.equal(metadataBatch?.vectors[0]?.get(0), 12n);
  const files = source.metadataTable?.('files');
  assert(files);
  assert(files.atSnapshot?.({ snapshotId: 12n }));

  const withoutMetadata = icebergSource({
    schema: { fields },
    async *scanColumns() {},
  });
  assert.equal(withoutMetadata.metadataTable?.('snapshots'), undefined);
});

test('declines broad partition collection and prefers exact partition counts', async () => {
  let collected = 0;
  let scanned = 0;
  let localCountOptions: IcebergScanOptions | undefined;
  let localCountInput: unknown;
  let fallbackCountOptions:
    Parameters<NonNullable<IcebergScanTable['countRows']>>[0];
  const table: IcebergScanTable = {
    exactColumnPredicates: true,
    schema: { fields: [{ id: 1, name: 'id', type: 'int' }] },
    async *scanColumns(options) {
      scanned++;
      assert.equal(options.columns[0], 'id');
      yield { rowCount: 1, columns: { id: [3] } };
    },
    async runLocalColumnPartitions<T>(
      options: IcebergScanOptions,
      _program: URL,
      input: unknown,
    ): Promise<readonly T[] | undefined> {
      if (input === 'count') {
        localCountOptions = options;
        localCountInput = input;
        return [];
      }
      collected++;
      return [];
    },
    async countRows(options) {
      fallbackCountOptions = options;
      return 7n;
    },
  };
  const source = icebergSource(table, {
    estimatedRows: 10,
    snapshotId: 9n,
  });
  const id = source.columns.find(({ name }) => name === 'id');
  assert(id);
  const [batch] = await Array.fromAsync(source.scan({
    columns: [id],
    where: { op: 'eq', column: ['id'], value: 3 },
    collectPartitions: true,
  }));
  assert.equal(batch?.vectors[0]?.get(0), 3);
  assert.equal(collected, 0);
  assert.equal(scanned, 1);

  const count = source.countRows;
  assert(count);
  assert.equal(await count({
    where: {
      op: 'and', predicates: [
        { op: 'eq', column: ['id'], value: 1 },
        { op: 'eq', column: ['id'], value: 2 },
      ],
    },
  }), 0n);
  assert.equal(localCountInput, 'count');
  assert.deepEqual(localCountOptions?.columns, []);
  assert.equal(localCountOptions?.snapshotId, 9n);
  assert.equal(await count({
    where: { op: 'eq', column: ['id'], value: 1 },
  }), 7n);
  assert.equal(fallbackCountOptions?.snapshotId, 9n);
  assert(fallbackCountOptions?.where);
});

test('estimates nested predicate selectivity before collecting partitions', async () => {
  let localRuns = 0;
  let scanRuns = 0;
  const table: IcebergScanTable = {
    schema: {
      fields: [{ id: 1, name: 'id', type: 'int', distinctValues: 100 }],
    },
    async *scanColumns() {
      scanRuns++;
      yield { rowCount: 1, columns: { id: [1] } };
    },
    async runLocalColumnPartitions<T>(): Promise<readonly T[] | undefined> {
      localRuns++;
      return [];
    },
  };
  const source = icebergSource(table, { estimatedRows: 100 });
  const id = source.columns.find(({ name }) => name === 'id');
  assert(id);
  const scan = async (where: NonNullable<ScanRequest['where']>) => {
    return Array.fromAsync(source.scan({
      columns: [id], where, collectPartitions: true,
    }));
  };

  await scan({ op: 'eq', column: ['id'], value: 1 });
  await scan({ op: 'in', column: ['id'], values: [1, 2] });
  await scan({ op: 'lt', column: ['id'], value: 10 });
  await scan({ op: 'is-null', column: ['id'] });
  await scan({ op: 'neq', column: ['id'], value: 1 });
  await scan({
    op: 'or', predicates: [
      { op: 'eq', column: ['id'], value: 1 },
      { op: 'eq', column: ['id'], value: 2 },
    ],
  });
  await scan({
    op: 'and', predicates: [
      { op: 'eq', column: ['id'], value: 1 },
      { op: 'is-null', column: ['id'] },
    ],
  });
  const unknownDistinct = icebergSource({
    schema: { fields: [{ id: 2, name: 'id', type: 'int' }] },
    async *scanColumns() {
      yield { rowCount: 0, columns: { id: [] } };
    },
    async runLocalColumnPartitions<T>(): Promise<readonly T[] | undefined> {
      return [];
    },
  }, { estimatedRows: 100 });
  const unknownId = unknownDistinct.columns.find(({ name }) => name === 'id');
  assert(unknownId);
  await Array.fromAsync(unknownDistinct.scan({
    columns: [unknownId],
    where: { op: 'in', column: ['id'], values: [1, 2] },
    collectPartitions: true,
  }));
  assert.equal(localRuns, 5);
  assert.equal(scanRuns, 2);

  const empty = icebergSource({
    schema: { fields: [{ id: 1, name: 'id', type: 'int', distinctValues: 0 }] },
    async *scanColumns() {
      yield { rowCount: 0, columns: { id: [] } };
    },
    async runLocalColumnPartitions<T>(): Promise<readonly T[] | undefined> {
      localRuns++;
      return [];
    },
  }, { estimatedRows: 100 });
  const emptyId = empty.columns.find(({ name }) => name === 'id');
  assert(emptyId);
  await Array.fromAsync(empty.scan({
    columns: [emptyId],
    where: { op: 'eq', column: ['id'], value: 1 },
    collectPartitions: true,
  }));
  await Array.fromAsync(empty.scan({
    columns: [emptyId],
    where: { op: 'in', column: ['id'], values: [1, 2] },
    collectPartitions: true,
  }));
  assert.equal(localRuns, 7);
});

test('reads a tag named like a snapshot ID when no snapshot has that ID',
  () => {
    const table: IcebergScanTable = {
      schema: { fields: [{ id: 1, name: 'id', type: 'long' }] },
      async *scanColumns() {},
      metadata: {
        'current-snapshot-id': 2n,
        snapshots: [
          { 'snapshot-id': 1n, summary: { 'total-records': '10' } },
          { 'snapshot-id': 2n, summary: { 'total-records': '20' } },
        ],
        refs: {
          main: { 'snapshot-id': 2n, type: 'branch' },
          20241231: { 'snapshot-id': 1n, type: 'tag' },
          2: { 'snapshot-id': 1n, type: 'tag' },
        },
      },
    };
    const source = icebergSource(table);
    const rows = (selection: Parameters<
      NonNullable<typeof source.atSnapshot>
    >[0]) => source.atSnapshot?.(selection).estimatedRows;
    // `VERSION AS OF '20241231'`: no such snapshot, so the tag is read.
    assert.equal(rows({ snapshotId: 20241231n, versionName: '20241231' }), 10);
    // A snapshot with that ID wins over a tag of the same name.
    assert.equal(rows({ snapshotId: 2n, versionName: '2' }), 20);
    // A bare number never falls back to a tag.
    assert.throws(() => rows({ snapshotId: 20241231n }), /Unknown snapshot/u);
  });

test('uses Puffin distinct counts and omits unsupported metadata scans', () => {
  const source = icebergSource({
    schema: { fields: [{ id: 1, name: 'id', type: 'int' }] },
    metadata: {
      'current-snapshot-id': 4n,
      snapshots: [{ 'snapshot-id': 4n, 'sequence-number': 1n }],
      statistics: [{
        'snapshot-id': 4n,
        'blob-metadata': [{
          type: 'apache-datasketches-theta-v1',
          fields: [1],
          'snapshot-id': 4n,
          'sequence-number': 1n,
          properties: { ndv: '6' },
        }],
      }],
      properties: { owner: 'analytics' },
    },
    async *scanColumns() {},
  });

  assert.equal(
    source.columns.find(({ name }) => name === 'id')?.distinctValues,
    6,
  );
  assert.equal(source.metadataTable?.('snapshots'), undefined);
  assert(source.metadataTable?.('properties'));
});
