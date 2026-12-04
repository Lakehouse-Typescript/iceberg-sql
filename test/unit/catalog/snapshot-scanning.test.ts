import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  icebergScanMetadataFields,
  partitionStructType,
} from '../../../src/iceberg/scan/scan-metadata-columns.ts';
import {
  currentSchema,
  exactLong,
  fieldsAtSnapshot,
  partitionFields,
  puffinDistinctValues,
  rebindFields,
  snapshotIdForSelection,
  snapshotRowEstimate,
} from '../../../src/iceberg/table-metadata.ts';
import type {
  IcebergSnapshotMetadata,
} from '../../../src/iceberg/table-metadata.ts';
import {
  snapshotRangeTable,
} from '../../../src/iceberg/scan/snapshot-range.ts';
import {
  snapshotRangeSelection,
  snapshotSelection,
} from '../../../src/iceberg/scan/snapshot-selection.ts';
import { SqlError } from '../../../src/shared/errors.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import type { Expr } from '../../../src/parser/ast.ts';
import type {
  IcebergChange,
  IcebergField,
  IcebergRangeRead,
  IcebergRangeScanOptions,
  IcebergScanTable,
} from '../../../src/table-source/source.ts';
import { date } from '../../../src/values/values.ts';
import type { SqlRow } from '../../../src/values/values.ts';
import { timestamp, timestampMillis } from '../../../src/values/timestamp.ts';

function expression(sql: string): Expr {
  const statement = parseSql(`SELECT ${sql}`);
  assert.equal(statement.type, 'select');
  const selected = statement.columns[0]?.expr;
  assert(selected);
  return selected;
}

test('projects Iceberg partition metadata across specs and nested source IDs', () => {
  const fields: IcebergField[] = [
    { id: 1, name: 'event_time', type: 'timestamp' },
    { id: 2, name: 'amount', type: 'decimal(12,2)' },
    {
      id: 3,
      name: 'details',
      type: {
        type: 'struct',
        fields: [{ id: 4, name: 'region_id', type: 'long' }],
      },
    },
  ];
  const table: IcebergScanTable = {
    schema: { 'schema-id': 1, fields },
    metadata: {
      'current-schema-id': 1,
      schemas: [{ 'schema-id': 1, fields }],
      'partition-specs': [
        {
          'spec-id': 0,
          fields: [
            {
              'field-id': 1000,
              'source-id': 1,
              name: 'event_day',
              transform: 'day',
            },
            {
              'field-id': 1001,
              'source-id': 2,
              name: 'amount_bucket',
              transform: 'truncate[4]',
            },
          ],
        },
        {
          'spec-id': 1,
          fields: [
            {
              'field-id': 1000,
              'source-id': 1,
              name: 'event_day',
              transform: 'identity',
            },
            {
              'field-id': 1001,
              'source-id': 2,
              name: 'amount_bucket',
              transform: 'bucket[8]',
            },
            {
              'field-id': 1002,
              'source-id': 4,
              name: 'region',
              transform: 'identity',
            },
            {
              'field-id': 1003,
              'source-id': 2,
              name: 'event_day',
              transform: 'identity',
            },
            {
              'field-id': 1004,
              'source-id': 2,
              name: 'retired_amount',
              transform: 'void',
            },
            {
              'field-id': 1005,
              'source-id': 999,
              name: 'unknown',
              transform: 'identity',
            },
          ],
        },
      ],
    },
    async *scanColumns() {},
  };

  const fieldsFromMetadata = icebergScanMetadataFields(table);
  assert.deepEqual(fieldsFromMetadata.slice(0, 2), [
    { id: 2147483646, name: '_file', type: 'string', required: true },
    { id: 2147483645, name: '_pos', type: 'long', required: true },
  ]);
  const partition = fieldsFromMetadata[2];
  assert(partition && typeof partition.type === 'object');
  assert.equal(partition.type.type, 'struct');
  assert('fields' in partition.type);
  assert.deepEqual(partition.type.fields, [
    { id: 1000, name: 'event_day', type: 'timestamp', required: false },
    { id: 1001, name: 'amount_bucket', type: 'int', required: false },
    { id: 1002, name: 'region', type: 'long', required: false },
    {
      id: 1003,
      name: 'event_day_1003',
      type: 'decimal(12,2)',
      required: false,
    },
    {
      id: 1004,
      name: 'retired_amount',
      type: 'decimal(12,2)',
      required: false,
    },
  ]);
  assert.deepEqual(partitionStructType(table), partition.type);
  const formatThree = icebergScanMetadataFields({
    ...table,
    metadata: { ...table.metadata, 'format-version': 3 },
  });
  assert.deepEqual(formatThree.slice(3), [
    { id: 2147483540, name: '_row_id', type: 'long', required: false },
    {
      id: 2147483539,
      name: '_last_updated_sequence_number',
      type: 'long',
      required: false,
    },
  ]);

  const widened = icebergScanMetadataFields({
    schema: {
      fields: [
        { id: 5, name: 'int_source', type: 'integer' },
        { id: 6, name: 'long_source', type: 'long' },
        { id: 7, name: 'float_source', type: 'float' },
        { id: 8, name: 'double_source', type: 'double' },
        { id: 9, name: 'small_decimal', type: 'decimal(8,2)' },
        { id: 10, name: 'large_decimal', type: 'decimal(12,2)' },
        { id: 11, name: 'uuid_source', type: { type: 'uuid' } },
      ],
    },
    metadata: {
      'partition-specs': [
        {
          'spec-id': 0,
          fields: [
            {
              'field-id': 100, 'source-id': 5,
              name: 'whole', transform: 'year',
            },
            {
              'field-id': 101, 'source-id': 8,
              name: 'real', transform: 'identity',
            },
            {
              'field-id': 102, 'source-id': 9,
              name: 'amount', transform: 'identity',
            },
            {
              'field-id': 103, 'source-id': 5,
              name: 'fallback', transform: 'unknown',
            },
            {
              'field-id': 106, 'source-id': 11,
              name: 'opaque', transform: 'identity',
            },
          ],
        },
        {
          'spec-id': 1,
          fields: [
            {
              'field-id': 100, 'source-id': 6,
              name: 'whole', transform: 'identity',
            },
            {
              'field-id': 101, 'source-id': 7,
              name: 'real', transform: 'identity',
            },
            {
              'field-id': 107, 'source-id': 8,
              name: 'real_up', transform: 'identity',
            },
            {
              'field-id': 102, 'source-id': 10,
              name: 'amount', transform: 'identity',
            },
            {
              'field-id': 103, 'source-ids': [],
              name: 'fallback', transform: 'unknown',
            },
            {
              'source-ids': [],
              name: 'missing_source', transform: 'identity',
            },
            {
              'field-id': 104, 'source-ids': [7],
              name: 'by_source_ids', transform: 'identity',
            },
            {
              'field-id': 105, 'source-id': 999,
              name: 'unresolved', transform: 'identity',
            },
          ],
        },
        {
          'spec-id': 2,
          fields: [
            {
              'field-id': 101, 'source-id': 8,
              name: 'real', transform: 'identity',
            },
            {
              'field-id': 107, 'source-id': 7,
              name: 'real_up', transform: 'identity',
            },
          ],
        },
      ],
    },
    async *scanColumns() {},
  });
  const widenedPartition = widened[2];
  assert(widenedPartition && typeof widenedPartition.type === 'object');
  assert('fields' in widenedPartition.type);
  assert.deepEqual(widenedPartition.type.fields, [
    { id: 100, name: 'whole', type: 'long', required: false },
    { id: 101, name: 'real', type: 'double', required: false },
    { id: 102, name: 'amount', type: 'decimal(12,2)', required: false },
    { id: 103, name: 'fallback', type: 'integer', required: false },
    { id: 104, name: 'by_source_ids', type: 'float', required: false },
    { id: 106, name: 'opaque', type: 'uuid', required: false },
    { id: 107, name: 'real_up', type: 'double', required: false },
  ]);
  const legacyPartition = icebergScanMetadataFields({
    schema: { fields },
    metadata: {
      'partition-spec': [
        { 'source-id': 1, name: 'by_name', transform: 'month' },
        { 'source-id': 2, name: 'by_name', transform: 'hour' },
      ],
    },
    async *scanColumns() {},
  })[2];
  assert(legacyPartition && typeof legacyPartition.type === 'object');
  assert('fields' in legacyPartition.type);
  assert.deepEqual(legacyPartition.type.fields, [
    { name: 'by_name', type: 'int', required: false },
    { name: 'by_name_1', type: 'int', required: false },
  ]);

  const metadataSchemaPartition = icebergScanMetadataFields({
    metadata: {
      schema: {
        fields: [{ id: 12, name: 'partition_source', type: 'decimal(8,2)' }],
      },
      'partition-spec': [{
        'source-id': 12,
        name: 'amount',
        transform: 'identity',
      }],
    },
    async *scanColumns() {},
  })[2];
  assert(
    metadataSchemaPartition &&
      typeof metadataSchemaPartition.type === 'object',
  );
  assert('fields' in metadataSchemaPartition.type);
  assert.deepEqual(metadataSchemaPartition.type.fields, [
    { name: 'amount', type: 'decimal(8,2)', required: false },
  ]);

  const emptyPartition = icebergScanMetadataFields({
    async *scanColumns() {},
  })[2];
  assert(emptyPartition && typeof emptyPartition.type === 'object');
  assert('fields' in emptyPartition.type);
  assert.deepEqual(emptyPartition.type.fields, []);
});

test('resolves snapshot schema, partitions, and row-estimate boundaries', () => {
  const oldFields: IcebergField[] = [
    { id: 1, name: 'id', type: 'integer' },
    { id: 2, name: 'kept', type: 'boolean' },
  ];
  const currentFields: IcebergField[] = [
    { id: 1, name: 'id', type: 'long' },
    { id: 2, name: 'kept', type: 'string' },
  ];
  const legacySchema = {
    'schema-id': 0,
    fields: [{ id: 9, name: 'legacy', type: 'date' }],
  } satisfies NonNullable<IcebergSnapshotMetadata['schema']>;
  const metadata: IcebergSnapshotMetadata = {
    'current-schema-id': 2,
    'current-snapshot-id': 2n,
    schema: legacySchema,
    schemas: [
      { 'schema-id': 1, fields: oldFields },
      { 'schema-id': 2, fields: currentFields },
    ],
    snapshots: [
      { 'snapshot-id': 0n, 'schema-id': 0, summary: { 'total-records': '0' } },
      {
        'snapshot-id': 1n,
        'sequence-number': 4,
        'schema-id': 1,
        summary: { 'total-records': '7' },
      },
      { 'snapshot-id': 2n, 'schema-id': 2, summary: { 'total-records': '11' } },
      { 'snapshot-id': 3n, 'schema-id': 3 },
    ],
    statistics: [
      {
        'snapshot-id': 2n,
        'blob-metadata': [{
          type: 'apache-datasketches-theta-v1',
          fields: [1],
          properties: { ndv: '99' },
        }],
      },
      {
        'snapshot-id': 1n,
      },
      {
        'snapshot-id': 1n,
        'blob-metadata': [
          { type: 'other-sketch', fields: [1] },
          { type: 'apache-datasketches-theta-v1', fields: [1, 2] },
          {
            type: 'apache-datasketches-theta-v1',
            fields: [99],
            properties: { ndv: '99' },
          },
          {
            type: 'apache-datasketches-theta-v1',
            fields: [0],
            'snapshot-id': 1n,
            'sequence-number': 4,
            properties: { ndv: '99' },
          },
          {
            type: 'apache-datasketches-theta-v1',
            fields: [1],
            'snapshot-id': 2n,
            'sequence-number': 4,
            properties: { ndv: '99' },
          },
          {
            type: 'apache-datasketches-theta-v1',
            fields: [1],
            'snapshot-id': 1n,
            'sequence-number': 3,
            properties: { ndv: '99' },
          },
          {
            type: 'apache-datasketches-theta-v1',
            fields: [1],
            'snapshot-id': 1n,
            'sequence-number': 4,
            properties: { ndv: 'not a number' },
          },
          {
            type: 'apache-datasketches-theta-v1',
            fields: [1],
            'snapshot-id': 1n,
            'sequence-number': 4,
            properties: { ndv: '9'.repeat(400) },
          },
          {
            type: 'apache-datasketches-theta-v1',
            fields: [1],
            'snapshot-id': 1n,
            'sequence-number': 4,
            properties: { ndv: '5' },
          },
          {
            type: 'apache-datasketches-theta-v1',
            fields: [1],
            'snapshot-id': 1n,
            'sequence-number': 4,
            properties: { ndv: '6' },
          },
        ],
      },
    ],
    refs: {
      release: { type: 'tag', 'snapshot-id': 1n },
      feature: { type: 'branch', 'snapshot-id': 1n },
    },
    'snapshot-log': [
      { 'snapshot-id': 1n, 'timestamp-ms': 1_000 },
      { 'snapshot-id': 2n, 'timestamp-ms': 2_000 },
    ],
    'default-spec-id': 7,
    'partition-specs': [
      {
        'spec-id': 6,
        fields: [{ 'source-id': 1, name: 'old_part', transform: 'identity' }],
      },
      {
        'spec-id': 7,
        fields: [{ 'source-id': 2, name: 'part', transform: 'identity' }],
      },
    ],
    'partition-spec': [
      { 'source-id': 1, name: 'legacy_part', transform: 'identity' },
    ],
  };
  const table: IcebergScanTable = {
    schema: { 'schema-id': 2, fields: currentFields },
    metadata,
    async *scanColumns() {},
  };

  assert.equal(currentSchema(metadata)?.['schema-id'], 2);
  assert.equal(currentSchema({ schema: legacySchema }), legacySchema);
  assert.equal(exactLong(7), 7n);
  assert.equal(exactLong(7n), 7n);
  assert.equal(exactLong(1.5), undefined);
  assert.equal(exactLong(Number.MAX_SAFE_INTEGER + 1), undefined);
  assert.equal(exactLong(9_223_372_036_854_775_808n), undefined);
  assert.equal(snapshotRowEstimate(undefined), undefined);
  assert.equal(snapshotRowEstimate(metadata), 11);
  assert.equal(snapshotRowEstimate(metadata, { snapshotId: 1n }), 7);
  assert.equal(snapshotRowEstimate(metadata, { ref: 'release' }), 7);
  assert.equal(snapshotRowEstimate(metadata, { ref: 'missing' }), undefined);
  assert.equal(snapshotRowEstimate(metadata, { asOf: 1_500 }), 7);
  assert.equal(snapshotRowEstimate(metadata, { asOf: new Date(1_500) }), 7);
  assert.equal(snapshotIdForSelection(metadata, { asOf: 1_500 }), 1n);
  assert.equal(
    snapshotIdForSelection(metadata, { asOf: new Date(1_500) }),
    1n,
  );
  assert.equal(snapshotIdForSelection(metadata, { ref: 'missing' }), undefined);
  assert.equal(snapshotIdForSelection(metadata, { ref: 'main' }), 2n);
  assert.equal(snapshotIdForSelection({
    'current-snapshot-id': 2n,
  }, { asOf: 1_500 }), undefined);
  assert.equal(
    snapshotIdForSelection({ 'current-snapshot-id': -2 }),
    undefined,
  );
  assert.equal(
    snapshotRowEstimate(metadata, { snapshotId: 1n, ref: 'release' }),
    undefined,
  );
  assert.equal(snapshotRowEstimate({ 'current-snapshot-id': -1 }), 0);
  assert.equal(snapshotRowEstimate({ 'current-snapshot-id': null }), 0);
  assert.equal(snapshotRowEstimate({ 'current-snapshot-id': 5 }), undefined);
  assert.equal(snapshotRowEstimate({
    'current-snapshot-id': Number.MAX_SAFE_INTEGER + 1,
  }), undefined);
  assert.equal(snapshotRowEstimate({
    'current-snapshot-id': 5,
    snapshots: [{ 'snapshot-id': 5, summary: { 'total-records': '1.5' } }],
  }), undefined);
  assert.deepEqual(
    puffinDistinctValues(metadata, currentFields, { snapshotId: 1n }),
    new Map([[1, 5]]),
  );
  assert.deepEqual(
    puffinDistinctValues(metadata, [
      ...currentFields,
      { name: 'unassigned', type: 'int' },
    ], { snapshotId: 1n }),
    new Map([[1, 5]]),
  );
  assert.deepEqual(
    puffinDistinctValues(metadata, currentFields, {
      snapshotId: 1n, ref: 'release',
    }),
    new Map(),
  );
  assert.deepEqual(puffinDistinctValues({
    'current-snapshot-id': 4n,
    statistics: [{
      'snapshot-id': 4n,
      'blob-metadata': [{
        type: 'apache-datasketches-theta-v1',
        fields: [1],
        'snapshot-id': 4n,
        properties: { ndv: '2' },
      }],
    }],
  }, currentFields), new Map([[1, 2]]));
  assert.deepEqual(
    puffinDistinctValues({ 'current-snapshot-id': -1 }, currentFields),
    new Map(),
  );
  assert.equal(snapshotRowEstimate({
    'current-snapshot-id': 5,
    snapshots: [{
      'snapshot-id': 5,
      summary: { 'total-records': '9007199254740992' },
    }],
  }), undefined);
  assert.deepEqual(
    partitionFields(metadata), metadata['partition-specs']?.[1]?.fields,
  );
  const partitionSpec = metadata['partition-spec'];
  assert(partitionSpec);
  assert.deepEqual(partitionFields({ 'partition-spec': partitionSpec }),
    partitionSpec);
  assert.deepEqual(partitionFields({}), []);

  const projected: IcebergField[] = [
    { name: 'id', type: 'integer', distinctValues: 4 },
    { name: 'kept', type: 'boolean' },
    { name: 'gone', type: 'string' },
  ];
  assert.deepEqual(
    fieldsAtSnapshot(table, projected, { snapshotId: 1n }, true),
    [
      { ...oldFields[0], distinctValues: 4 },
      oldFields[1],
    ],
  );
  assert.deepEqual(
    fieldsAtSnapshot(table, projected, { snapshotId: 1n }, false),
    oldFields,
  );
  assert.deepEqual(
    fieldsAtSnapshot(table, projected, { ref: 'feature' }, true),
    projected,
  );
  assert.deepEqual(
    fieldsAtSnapshot(table, projected, { ref: 'main' }, true),
    projected,
  );
  assert.deepEqual(
    fieldsAtSnapshot(
      { ...table, metadata: undefined }, projected, { snapshotId: 1n }, true,
    ),
    projected,
  );
  assert.throws(
    () => fieldsAtSnapshot(table, projected, { ref: 'missing' }, false),
    { sqlCode: 'SNAPSHOT_NOT_FOUND' },
  );
  assert.throws(
    () => fieldsAtSnapshot(table, projected, { snapshotId: 999n }, false),
    { sqlCode: 'SNAPSHOT_NOT_FOUND' },
  );
  assert.throws(
    () => fieldsAtSnapshot(table, projected, { asOf: 500 }, false),
    { sqlCode: 'SNAPSHOT_NOT_FOUND' },
  );
  assert.throws(
    () => fieldsAtSnapshot(table, projected, { snapshotId: 3n }, false),
    { sqlCode: 'INVALID_RESPONSE' },
  );
  assert.deepEqual(
    fieldsAtSnapshot(table, projected, { snapshotId: 0n }, false),
    legacySchema.fields,
  );
  assert.deepEqual(fieldsAtSnapshot(table, projected, {}, true), projected);
  assert.deepEqual(
    fieldsAtSnapshot(table, projected, { snapshotId: 2n }, true),
    projected,
  );
  assert.deepEqual(fieldsAtSnapshot({
    ...table,
    metadata: {
      'current-schema-id': 2,
      schema: legacySchema,
      snapshots: [{ 'snapshot-id': 4n, 'schema-id': 0 }],
    },
  }, projected, { snapshotId: 4n }, false), legacySchema.fields);
  assert.deepEqual(rebindFields([
    { name: 'kept', type: 'boolean' },
    { id: 99, name: 'gone', type: 'string' },
  ], undefined, [{ id: 2, name: 'kept', type: 'varchar' }]), [
    { id: 2, name: 'kept', type: 'varchar' },
  ]);
});

test('selects snapshot IDs, refs, dates, and timestamp values', () => {
  const parameters: SqlRow = [];
  assert.deepEqual(
    snapshotSelection(
      { kind: 'version', value: expression("'release-1'") },
      parameters,
    ),
    { ref: 'release-1' },
  );
  assert.deepEqual(
    snapshotSelection(
      { kind: 'version', value: expression('9223372036854775807') },
      parameters,
    ),
    { snapshotId: 9223372036854775807n },
  );
  // Quoted digits keep their text, so a tag named like a date can be read
  // when no snapshot has that ID.
  assert.deepEqual(snapshotSelection({
    kind: 'version', value: expression("'+7'"),
  }, parameters), { snapshotId: 7n, versionName: '+7' });
  assert.deepEqual(snapshotSelection({
    kind: 'version', value: expression("'-7'"),
  }, parameters), { snapshotId: -7n, versionName: '-7' });
  assert.deepEqual(
    snapshotSelection(
      { kind: 'timestamp', value: expression("DATE '2024-02-03'") },
      parameters,
    ),
    { asOf: BigInt(date('2024-02-03').day) * 86_400_000n },
  );
  const expected = timestampMillis(timestamp('2024-02-03T10:20:30Z'));
  assert.deepEqual(snapshotSelection({
    kind: 'timestamp', value: expression("TIMESTAMP '2024-02-03 10:20:30Z'"),
  }, parameters), { asOf: expected });
  assert.deepEqual(snapshotSelection({
    kind: 'timestamp', value: expression("'2024-02-03'"),
  }, parameters), {
    asOf: timestampMillis(timestamp('2024-02-03T00:00:00')),
  });
  assert.deepEqual(
    snapshotSelection(
      { kind: 'timestamp', value: expression("'2024-02-03T10:20:30Z'") },
      parameters,
    ),
    { asOf: expected },
  );
  assert.deepEqual(
    snapshotSelection(
      { kind: 'timestamp', value: expression('1706955630000') },
      parameters,
    ),
    { asOf: 1706955630000n },
  );
  assert.throws(
    () => snapshotSelection(
      { kind: 'version', value: expression("'9223372036854775808'") },
      parameters,
    ),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.throws(
    () => snapshotSelection(
      { kind: 'timestamp', value: expression('TRUE') },
      parameters,
    ),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.throws(() => snapshotSelection({
    kind: 'version', value: expression("''"),
  }, parameters), { sqlCode: 'INVALID_ARGUMENT' });
});

test('binds table change ranges and validates their options', () => {
  const parameters: SqlRow = [];
  const selected = snapshotRangeSelection({
    kind: 'changes',
    start: expression('1'),
    end: expression("'branch'") ,
    computeUpdates: expression('TRUE'),
  }, parameters);
  assert.deepEqual(selected, {
    fromSnapshotExclusive: 1n,
    toSnapshot: 'branch',
    computeUpdates: true,
  });
  assert.deepEqual(snapshotRangeSelection({
    kind: 'appends',
    start: expression('2'),
    end: expression('3'),
  }, parameters), {
    fromSnapshotExclusive: 2n,
    toSnapshot: 3n,
  });
  assert.throws(() => snapshotRangeSelection({
    kind: 'changes',
    start: expression("'main'"),
    end: expression('3'),
    computeUpdates: expression('1'),
  }, parameters), /expects a boolean/);
});

test('scans change and append ranges in batches with their metadata columns', async () => {
  const fields: IcebergField[] = [{ id: 1, name: 'id', type: 'long' }];
  const ranges: IcebergRangeScanOptions[] = [];
  const changes: IcebergChange[] = [
    { row: { id: 4n }, type: 'INSERT', snapshotId: 2n, ordinal: 0 },
    { row: { id: 5n }, type: 'DELETE', snapshotId: 3n, ordinal: 1 },
  ];
  const table: IcebergScanTable = {
    schema: { fields },
    metadata: {
      snapshots: [
        { 'snapshot-id': 1n },
        { 'snapshot-id': 2n },
        { 'snapshot-id': 3n },
      ],
    },
    async *scanColumns() {},
    async *scanChanges(settings) {
      ranges.push(settings);
      yield* changes;
    },
    async *scanAppends(settings) {
      ranges.push(settings);
      yield { id: settings.toSnapshot };
    },
  };
  const range: IcebergRangeRead = {
    fromSnapshotExclusive: 1n,
    toSnapshot: 3n,
    computeUpdates: true,
  };
  const changeTable = snapshotRangeTable(table, fields, 'changes', range);
  assert.deepEqual(changeTable.fields, [
    ...fields,
    { name: '_change_type', type: 'string', required: true },
    { name: '_commit_snapshot_id', type: 'long', required: true },
    { name: '_change_ordinal', type: 'long', required: true },
  ]);
  const changeBatches = await Array.fromAsync(
    changeTable.table.scanColumns({
      columns: ['id', '_change_type', '_commit_snapshot_id', '_change_ordinal'],
    }),
  );
  assert.deepEqual(changeBatches, [{
    rowCount: 2,
    columns: {
      id: [4n, 5n],
      _change_type: ['INSERT', 'DELETE'],
      _commit_snapshot_id: [2n, 3n],
      _change_ordinal: [0, 1],
    },
  }]);
  assert.deepEqual(ranges[0], {
    ...range,
    columns: ['id'],
    signal: undefined,
  });

  const appendTable = snapshotRangeTable(table, fields, 'appends', range);
  assert.deepEqual(appendTable.fields, fields);
  assert.deepEqual(await Array.fromAsync(appendTable.table.scanColumns({
    columns: ['id', '_file'],
  })), [{ rowCount: 1, columns: { id: [3n], _file: [undefined] } }]);
  assert.deepEqual(ranges[1], { ...range, columns: ['id'], signal: undefined });
});

test('reads ranges without cached snapshot metadata and emits full batches', async () => {
  const fields: IcebergField[] = [{ id: 1, name: 'id', type: 'long' }];
  const rows = Array.from({ length: 1_024 }, (_, id) => ({ id: BigInt(id) }));
  const source: IcebergScanTable = {
    async *scanColumns() {},
    async *scanAppends() {
      yield* rows;
    },
  };
  const ranged = snapshotRangeTable(source, fields, 'appends', {
    fromSnapshotExclusive: 1n,
    toSnapshot: 2n,
  });
  const batches = await Array.fromAsync(ranged.table.scanColumns({
    columns: ['id'],
  }));

  assert.deepEqual(batches.map(({ rowCount }) => rowCount), [1_024]);
  assert.equal(batches[0]?.columns.id?.[1_023], 1_023n);
});

test('accepts reference ranges and stops a cancelled range scan', async () => {
  const fields: IcebergField[] = [{ id: 1, name: 'id', type: 'long' }];
  const source: IcebergScanTable = {
    metadata: { snapshots: [{ 'snapshot-id': 1n }] },
    async *scanColumns() {},
    async *scanAppends() {
      yield { id: 1n };
    },
  };
  const ranged = snapshotRangeTable(source, fields, 'appends', {
    fromSnapshotExclusive: 'main',
    toSnapshot: 'main',
  });
  const controller = new AbortController();
  const reason = new Error('stop range scan');
  controller.abort(reason);
  await assert.rejects(
    Array.fromAsync(ranged.table.scanColumns({
      columns: ['id'],
      signal: controller.signal,
    })),
    (error) => error === reason,
  );
});

test('rejects unsupported or invalid snapshot range scans', () => {
  const fields: IcebergField[] = [{ name: 'id', type: 'long' }];
  const range: IcebergRangeRead = {
    fromSnapshotExclusive: 1n,
    toSnapshot: 2n,
  };
  const empty: IcebergScanTable = { async *scanColumns() {} };
  assert.throws(
    () => snapshotRangeTable(empty, fields, 'changes', range),
    (error) =>
      error instanceof SqlError && error.sqlCode === 'UNSUPPORTED_FEATURE',
  );
  assert.throws(
    () => snapshotRangeTable(empty, fields, 'appends', range),
    (error) =>
      error instanceof SqlError && error.sqlCode === 'UNSUPPORTED_FEATURE',
  );
  const withReservedField: IcebergScanTable = {
    ...empty,
    async *scanChanges() {},
  };
  assert.throws(
    () => snapshotRangeTable(withReservedField, [
      ...fields,
      { name: '_change_type', type: 'string' },
    ], 'changes', range),
    /reserved changelog column name/,
  );
  const expired: IcebergScanTable = {
    ...withReservedField,
    metadata: { snapshots: [{ 'snapshot-id': 1n }] },
  };
  assert.throws(
    () => snapshotRangeTable(expired, fields, 'changes', {
      fromSnapshotExclusive: 1n,
      toSnapshot: 99n,
    }),
    { sqlCode: 'SNAPSHOT_NOT_FOUND' },
  );
});
