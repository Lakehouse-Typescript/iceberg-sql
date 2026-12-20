import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  date, decimal, geography, geometry, memorySource, SqlSession,
  timestamp, toIcebergValues,
} from '../../../src/index.ts';
import type { IcebergColumn } from '../../../src/index.ts';

test('converts query values to native Iceberg values in column order', async () => {
  const session = new SqlSession().register('t', memorySource([
    { name: 'amount', type: 'decimal' },
    { name: 'day', type: 'date' },
  ], [[decimal('12.30'), date('1970-01-03')]]));
  const { rows, columns } = await session.query('SELECT * FROM t');
  assert.deepEqual(rows.map((row) => toIcebergValues(row, columns)), [
    ['12.30', 2],
  ]);
});

test('converts nested values and preserves timestamp precision', () => {
  const columns: readonly IcebergColumn[] = [
    {
      name: 'record', type: 'struct',
      icebergFieldType: { type: 'struct', fields: [
        { name: 'amount', type: 'decimal(8,2)' },
        { name: 'day', type: 'date' },
      ] },
    },
    { name: 'instant', type: 'timestamp', icebergType: 'timestamp_ns' },
  ];
  const result = toIcebergValues([
    {
      kind: 'struct',
      fields: { amount: decimal('-1.20'), day: date('1970-01-01') },
    },
    timestamp('1970-01-01T00:00:00.000000123'),
  ], columns);
  assert.deepEqual(result, [{ amount: '-1.20', day: 0 }, 123n]);
  assert.throws(() => toIcebergValues([], columns), /counts must match/);
});

test('converts geospatial values as native bytes', () => {
  const bytes = Uint8Array.from(Buffer.from(
    '0101000000000000000000F03F0000000000000040', 'hex',
  ));
  assert.deepEqual(toIcebergValues([
    geometry(bytes, 4326),
    { kind: 'list', elements: [geography(bytes)] },
  ], [
    { name: 'shape', type: 'geometry', icebergType: 'geometry' },
    { name: 'shapes', type: 'list', icebergFieldType: {
      type: 'list', element: 'geography(OGC:CRS84, spherical)',
    } },
  ]), [bytes, [bytes]]);
});
