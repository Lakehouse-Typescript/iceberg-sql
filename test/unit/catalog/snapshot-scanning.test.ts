import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  icebergScanMetadataFields,
  partitionStructType,
} from '../../../src/iceberg/scan/scan-metadata-columns.ts';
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
  assert.deepEqual(
    snapshotSelection(
      { kind: 'timestamp', value: expression("DATE '2024-02-03'") },
      parameters,
    ),
    { asOf: BigInt(date('2024-02-03').day) * 86_400_000n },
  );
  const expected = timestampMillis(timestamp('2024-02-03T10:20:30Z'));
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
