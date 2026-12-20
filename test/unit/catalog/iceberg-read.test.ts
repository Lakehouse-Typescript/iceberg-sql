import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  convertIcebergField,
  convertIcebergValue,
  icebergColumn,
  icebergDecimalVector,
  icebergNestedType,
  writeIcebergFile,
} from '../../../src/iceberg/scan/read-values.ts';
import {
  isMetadataTable,
  isWholeHistoryMetadataTable,
  metadataScanTable,
} from '../../../src/iceberg/scan/metadata-table-source.ts';
import {
  run as collectPartitions,
  transfer as partitionBuffers,
} from '../../../src/iceberg/scan/column-partition-collect.ts';
import {
  maxCollectedPartitionBytes,
  maxCollectedPartitionRows,
} from '../../../src/iceberg/scan/scan-policy.ts';
import type {
  IcebergColumnBatch,
  IcebergField,
  IcebergScanTable,
} from '../../../src/table-source/source.ts';
import type {
  IcebergMetadataTable,
} from '../../../src/iceberg/scan/metadata-table-source.ts';
import {
  binary, date, decimal, file, time,
} from '../../../src/values/values.ts';
import { timestamp } from '../../../src/values/timestamp.ts';

test('projects Iceberg scalar columns, including unknown and spatial types', () => {
  assert.equal(
    icebergColumn({ name: 'id', type: 'int', required: true }).type,
    'integer',
  );
  assert.equal(icebergColumn({ name: 'created', type: 'timestamp' }).type,
    'timestamp');
  assert.equal(icebergColumn({ name: 'created_tz', type: 'timestamptz' }).type,
    'timestamptz');
  assert.equal(
    icebergColumn({ name: 'created_tz_ns', type: 'timestamptz_ns' }).type,
    'timestamptz',
  );
  assert.equal(icebergColumn({ name: 'created_date', type: 'date' }).type,
    'date');
  assert.equal(icebergColumn({ name: 'uuid', type: 'uuid' }).type, 'string');
  assert.equal(
    icebergColumn({ name: 'shape', type: 'geometry(EPSG:4326)' }).type,
    'geometry',
  );
  assert.equal(
    icebergColumn({
      name: 'area', type: 'geography(OGC:CRS84, spherical)',
    }).type,
    'geography',
  );
  assert.equal(
    icebergColumn({ name: 'shape', type: 'geometry' }).type,
    'geometry',
  );
  assert.equal(
    icebergColumn({ name: 'fixed', type: 'fixed[4]' }).type,
    'binary',
  );
  assert.equal(
    icebergColumn({ name: 'future', type: 'unknown' }).type,
    'unknown',
  );
  assert.equal(icebergColumn({
    name: 'items', type: { type: 'list', element: 'string' },
  }).type, 'list');
  assert.equal(icebergColumn({
    name: 'lookup', type: { type: 'map', key: 'string', value: 'long' },
  }).type, 'map');
  assert.equal(icebergColumn({
    name: 'defaulted', type: 'int', 'write-default': 0,
  }).hasWriteDefault, true);
  assert.equal(icebergColumn({ name: 'optional', type: 'int' }).nullable, true);
  assert.equal(icebergColumn({
    name: 'required', type: 'int', required: true,
  }).nullable, false);
  assert.equal(icebergNestedType('string'), undefined);
  assert.throws(() => icebergColumn({ name: 'broken', type: 'struct' }), {
    sqlCode: 'INVALID_RESPONSE',
  });
  assert.throws(() => icebergColumn({ name: 'custom', type: 'custom' }), {
    sqlCode: 'UNSUPPORTED_FEATURE',
  });
});

test('converts nested Iceberg structs, lists, and maps with nulls', () => {
  const struct: IcebergField['type'] = {
    type: 'struct',
    fields: [
      { name: 'count', type: 'long', required: true },
      { name: 'label', type: 'string' },
    ],
  };
  assert.deepEqual(
    convertIcebergField('payload', struct, { count: 4, extra: 'ignored' }),
    {
      kind: 'struct',
      fields: { count: 4n, label: null },
    },
  );
  assert.equal(convertIcebergField('payload', struct, null), null);

  assert.deepEqual(
    convertIcebergField(
      'items', { type: 'list', element: 'int' }, [1, null, 3],
    ),
    { kind: 'list', elements: [1, null, 3] },
  );
  assert.deepEqual(
    convertIcebergField('lookup', {
      type: 'map', key: 'string', value: 'long',
    }, new Map([['one', 1], ['two', null]])),
    { kind: 'map', entries: [['one', 1n], ['two', null]] },
  );
  assert.deepEqual(
    convertIcebergField('lookup', {
      type: 'map', key: 'string', value: 'int',
    }, [['one', 1]]),
    { kind: 'map', entries: [['one', 1]] },
  );
  assert.deepEqual(
    convertIcebergField('lookup', {
      type: 'map', key: 'string', value: 'int',
    }, { one: 1 }),
    { kind: 'map', entries: [['one', 1]] },
  );
  assert.throws(() => convertIcebergField('lookup', {
    type: 'map', key: 'string', value: 'int',
  }, 4), { sqlCode: 'INVALID_RESPONSE' });
});

test('converts Iceberg extended values and preserves source FILE metadata', () => {
  assert.equal(convertIcebergValue('n', 'unknown', 7, false), null);
  assert.equal(convertIcebergValue('n', 'integer', null, false), null);
  assert.deepEqual(convertIcebergValue('d', 'date', 3, false), date(3));
  assert.deepEqual(convertIcebergValue('t', 'time', 12n, false), time(12n));
  assert.deepEqual(convertIcebergValue('t', 'time', 12, false), time(12n));
  assert.deepEqual(
    convertIcebergValue('b', 'binary', Uint8Array.of(1, 2), false),
    binary(Uint8Array.of(1, 2)),
  );
  assert.deepEqual(convertIcebergValue('v', 'variant', {
    metadata: Uint8Array.of(1), value: Uint8Array.of(2),
  }, false), {
    kind: 'variant', metadata: Uint8Array.of(1), value: Uint8Array.of(2),
  });
  assert.deepEqual(
    convertIcebergValue('n', 'decimal', '1.20', false), decimal('1.20'),
  );
  assert.deepEqual(
    convertIcebergValue('ts', 'timestamp', 2n, true),
    timestamp(2n, false),
  );
  assert.deepEqual(
    convertIcebergValue('tsz', 'timestamptz', 2n, false),
    timestamp(2_000n, true),
  );
  assert.deepEqual(
    convertIcebergValue('ts', 'timestamp', -2, false),
    timestamp(-2_000n, false),
  );
  assert.equal(convertIcebergValue('id', 'bigint', 42, false), 42n);
  assert.equal(convertIcebergValue('flag', 'boolean', true, false), true);
  assert.equal(
    convertIcebergValue('label', 'string', 'iceberg', false),
    'iceberg',
  );
  assert.equal(convertIcebergValue('ratio', 'double', 1.5, false), 1.5);

  const original = {
    uri: 's3://bucket/file',
    offset: 7n,
    size: 11n,
    content_type: 'text/plain',
    checksum: 'abc',
    inline: Uint8Array.of(65),
  };
  const attachment = convertIcebergField('attachment', 'file', original);
  assert(
    attachment !== null &&
      typeof attachment === 'object' &&
      'kind' in attachment &&
      attachment.kind === 'file',
  );
  assert.deepEqual(writeIcebergFile(attachment), original);
  const directAttachment = convertIcebergValue(
    'attachment', 'file', original, false,
  );
  assert(directAttachment && typeof directAttachment === 'object');
  assert.equal(directAttachment.kind, 'file');
  const noUriFile = convertIcebergField('attachment', 'file', {
    uri: null,
    offset: null,
    size: null,
    content_type: null,
    checksum: null,
    inline: Uint8Array.of(67),
  });
  assert(noUriFile && typeof noUriFile === 'object');
  assert.equal(noUriFile.kind, 'file');
  assert.deepEqual(writeIcebergFile(file({
    uri: null,
    offset: null,
    size: null,
    content_type: null,
    checksum: null,
    inline: binary(Uint8Array.of(66)),
  })), {
    uri: null,
    offset: null,
    size: null,
    content_type: null,
    checksum: null,
    inline: Uint8Array.of(66),
  });
  assert.deepEqual(writeIcebergFile(file({
    uri: 's3://bucket/inline-null',
    offset: null,
    size: null,
    content_type: null,
    checksum: null,
    inline: null,
  })), {
    uri: 's3://bucket/inline-null',
    offset: null,
    size: null,
    content_type: null,
    checksum: null,
    inline: null,
  });
  const nullableFile = convertIcebergField('attachment', 'file', {
    uri: 's3://bucket/empty',
    offset: null,
    size: 1,
    content_type: null,
    checksum: null,
    inline: null,
  });
  assert(
    nullableFile && typeof nullableFile === 'object' &&
      nullableFile.kind === 'file',
  );
  assert.deepEqual(writeIcebergFile(nullableFile), {
    uri: 's3://bucket/empty',
    offset: null,
    size: 1n,
    content_type: null,
    checksum: null,
    inline: null,
  });
  assert.equal(convertIcebergField('attachment', 'file', null), null);
  for (const invalid of [
    'not an object',
    { uri: 3 },
    { offset: '3' },
    { size: Number.MAX_SAFE_INTEGER + 1 },
    { inline: [1, 2] },
  ]) {
    assert.throws(() => convertIcebergField('attachment', 'file', invalid), {
      sqlCode: 'INVALID_RESPONSE',
    });
  }
  assert.throws(() => convertIcebergValue('v', 'variant', {
    metadata: new Uint8Array(), value: 'not bytes',
  }, false), { sqlCode: 'INVALID_RESPONSE' });
  assert.throws(() => convertIcebergValue('n', 'integer', '1', false), {
    sqlCode: 'INVALID_RESPONSE',
  });
  assert.throws(() => convertIcebergValue('d', 'date', '2024-01-01', false), {
    sqlCode: 'INVALID_RESPONSE',
  });
});

test('reads decimal coefficients through a cached vector', () => {
  const vector = icebergDecimalVector(
    'amount', ['1.20', '1.20', null, 300n], 2,
  );
  assert.deepEqual(vector.get(0), decimal('1.20'));
  assert.deepEqual(vector.get(1), decimal('1.20'));
  assert.equal(vector.decimalCoefficient?.(0), 120n);
  assert.equal(vector.decimalCoefficient?.(2), null);
  assert.equal(vector.decimalCoefficient?.(3), 300n);
  assert.deepEqual(vector.get(3), decimal('3.00'));
  assert.deepEqual(
    icebergDecimalVector('amount', ['1.2'], 3).decimalCoefficient?.(0),
    1_200n,
  );
  assert.throws(
    () => icebergDecimalVector('amount', ['bad']).get(0), /Invalid decimal/,
  );

  const cacheDisable = icebergDecimalVector(
    'amount', [
      ...Array.from({ length: 128 }, (_, index) => `${index}.0`),
      '128.0',
    ],
  );
  for (let index = 0; index < 129; index++) {cacheDisable.get(index);}
  const cacheRetain = icebergDecimalVector(
    'amount', [
      ...Array.from({ length: 128 }, (_, index) => `${index}.0`),
      '128.0',
    ],
  );
  for (let index = 0; index < 128; index++) {cacheRetain.get(index);}
  for (let hit = 0; hit < 128; hit++) {cacheRetain.get(0);}
  assert.deepEqual(cacheRetain.get(128), decimal('128.0'));
});

test('collects transferable Iceberg partitions and can count rows without packing', async () => {
  async function* batches(): AsyncGenerator<IcebergColumnBatch, void, unknown> {
    yield {
      rowCount: 4,
      columns: {
        number: [1, 2, 3, 4],
        wide: [1n, 2n, 3n, 4n],
        tag: ['a', 'a', 'b', 'b'],
        flags: [true, false, null, true],
      },
    };
  }
  const count = await collectPartitions(batches(), 'count');
  assert.equal(count, 4n);
  const collected = await collectPartitions(batches());
  assert(Array.isArray(collected));
  const columns = collected[0]?.columns ?? {};
  assert(columns.number instanceof Float64Array);
  assert(columns.wide instanceof BigInt64Array);
  assert.deepEqual(columns.tag, ['a', 'a', 'b', 'b']);
  assert.deepEqual(columns.flags, [true, false, null, true]);
  assert.equal(partitionBuffers(collected).length, 2);
  assert.deepEqual(partitionBuffers(count), []);

  async function* unsupported(): AsyncGenerator<
    IcebergColumnBatch, void, unknown
  > {
    yield { rowCount: 1, columns: { value: [{ object: true }] } };
  }
  assert.equal(await collectPartitions(unsupported()), undefined);
});

test('stops partition collection at its row and byte limits', async () => {
  async function* tooManyRows(): AsyncGenerator<
    IcebergColumnBatch, void, unknown
  > {
    yield { rowCount: maxCollectedPartitionRows + 1, columns: {} };
  }
  assert.equal(await collectPartitions(tooManyRows()), undefined);

  async function* tooManyBytes(): AsyncGenerator<
    IcebergColumnBatch, void, unknown
  > {
    yield {
      rowCount: 1,
      columns: {
        value: ['x'.repeat(Math.ceil(maxCollectedPartitionBytes / 2) + 1)],
      },
    };
  }
  assert.equal(await collectPartitions(tooManyBytes()), undefined);
});

test('checks packed values again when source vectors can change between reads', async () => {
  function changingValue(first: unknown, next: unknown): ArrayLike<unknown> {
    let reads = 0;
    return {
      length: 1,
      get 0() {
        return reads++ === 0 ? first : next;
      },
    };
  }
  async function* batches(
    values: ArrayLike<unknown>,
  ): AsyncGenerator<IcebergColumnBatch, void, unknown> {
    yield { rowCount: 1, columns: { value: values } };
  }
  await assert.rejects(
    collectPartitions(batches(changingValue(1, 'changed'))),
    { sqlCode: 'INTERNAL_ERROR' },
  );
  await assert.rejects(
    collectPartitions(batches(changingValue(1n, 'changed'))),
    { sqlCode: 'INTERNAL_ERROR' },
  );
});

test('scans metadata tables with selection, JSON values, and partition schemas', async () => {
  const selections: unknown[] = [];
  const table: IcebergScanTable = {
    schema: { fields: [{ id: 1, name: 'id', type: 'long' }] },
    metadata: {
      'partition-spec': [
        { 'source-id': 1, 'field-id': 1000, name: 'id', transform: 'identity' },
      ],
    },
    async *scanMetadata(name: IcebergMetadataTable, options) {
      selections.push([name, options]);
      if (name === 'snapshots') {
        yield { snapshot_id: 7n, summary: { operation: 'append' } };
      } else if (name === 'partitions') {
        yield {
          partition: {
            negative_zero: -0,
            nan: Number.NaN,
            positive_infinity: Infinity,
            negative_infinity: -Infinity,
          },
        };
      } else {
        yield {
          file_path: 'data.parquet',
          partition: { id: 3 },
          readable_metrics: new Map<string, unknown>([
            ['records', 9n],
            ['bytes', Uint8Array.of(1, 2)],
            ['nested', [1, { valid: true }, undefined]],
            ['optional', { valid: true, omitted: undefined }],
            ['negative_zero', -0],
            ['nan', Number.NaN],
            ['positive_infinity', Infinity],
            ['negative_infinity', -Infinity],
          ]),
        };
      }
    },
    async *scanColumns(): AsyncGenerator<IcebergColumnBatch, void, unknown> {}
  };
  assert.equal(isMetadataTable('snapshots'), true);
  assert.equal(isMetadataTable('unknown'), false);
  assert.equal(isWholeHistoryMetadataTable('all_files'), true);
  assert.equal(isWholeHistoryMetadataTable('files'), false);
  assert.equal(metadataScanTable({
    async *scanColumns(): AsyncGenerator<IcebergColumnBatch, void, unknown> {},
  }, 'files'), undefined);
  assert.throws(
    () => metadataScanTable({
      metadata: {},
      async *scanColumns(): AsyncGenerator<
        IcebergColumnBatch, void, unknown
      > {},
    }, 'files'),
    { sqlCode: 'UNSUPPORTED_FEATURE' },
  );
  assert.throws(
    () => metadataScanTable(table, 'snapshots', { snapshotId: 7n }),
    { sqlCode: 'INVALID_OPERATION' },
  );

  const snapshotTable = metadataScanTable(table, 'snapshots');
  assert(snapshotTable);
  const snapshotBatches = await Array.fromAsync(snapshotTable.scanColumns({
    columns: ['snapshot_id', 'summary'],
  }));
  assert.equal(snapshotBatches[0]?.columns.snapshot_id?.[0], 7n);
  assert.deepEqual(snapshotBatches[0]?.columns.summary?.[0], {
    operation: 'append',
  });
  assert.deepEqual(selections[0], ['snapshots', { signal: undefined }]);

  const fileTable = metadataScanTable(table, 'files', { snapshotId: 7n });
  assert(fileTable);
  const fileBatch = await Array.fromAsync(fileTable.scanColumns({
    columns: ['partition', 'readable_metrics'],
  }));
  assert.deepEqual(fileBatch[0]?.columns.partition?.[0], { id: 3 });
  assert.equal(
    fileBatch[0]?.columns.readable_metrics?.[0],
    '{"records":"9","bytes":"0102",' +
      '"nested":[1,{"valid":true},null],' +
      '"optional":{"valid":true},' +
      '"negative_zero":-0.0,"nan":"NaN",' +
      '"positive_infinity":"Infinity",' +
      '"negative_infinity":"-Infinity"}',
  );
  assert.deepEqual(selections[1], [
    'files', { snapshotId: 7n, signal: undefined },
  ]);

  const partitionsTable = metadataScanTable(table, 'partitions');
  assert(partitionsTable);
  const partitionBatches = await Array.fromAsync(
    partitionsTable.scanColumns({ columns: ['partition'] }),
  );
  assert.equal(
    partitionBatches[0]?.columns.partition?.[0],
    '{"negative_zero":-0.0,"nan":"NaN",' +
      '"positive_infinity":"Infinity",' +
      '"negative_infinity":"-Infinity"}',
  );

  const many = Array.from(
    { length: 1_025 }, (_, index) => ({ snapshot_id: index }),
  );
  const batchedTable = metadataScanTable({
    async *scanColumns(): AsyncGenerator<IcebergColumnBatch, void, unknown> {},
    async *scanMetadata(): AsyncGenerator<object, void, unknown> {
      yield* many;
    },
  }, 'snapshots');
  assert(batchedTable);
  const batches = await Array.fromAsync(batchedTable.scanColumns({
    columns: ['snapshot_id'],
  }));
  assert.deepEqual(batches.map(({ rowCount }) => rowCount), [1_024, 1]);

  const controller = new AbortController();
  const reason = new Error('stop metadata scan');
  controller.abort(reason);
  await assert.rejects(
    Array.fromAsync(snapshotTable.scanColumns({
      columns: ['snapshot_id'], signal: controller.signal,
    })),
    (error) => error === reason,
  );
});
