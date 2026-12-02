import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  IcebergColumnBatch,
  IcebergField,
  IcebergScanOptions,
  IcebergSourceOptions,
  IcebergScanTable,
} from '../../../src/table-source/source.ts';
import {
  icebergSource,
  icebergSourceFields,
  icebergSourceOptions,
  partitionColumnSource,
} from '../../../src/iceberg/scan/table-source.ts';
import { loadPartitionProgram } from '../../helpers/fixture-values.ts';

test('normalizes source options and resolves schema fields', () => {
  const fields: readonly IcebergField[] = [{ name: 'id', type: 'int' }];
  const options = icebergSourceOptions(fields, { estimatedRows: 25 });
  assert.deepEqual(options, { fields, estimatedRows: 25 });
  const explicit: IcebergSourceOptions = { snapshotId: 7n };
  assert.equal(icebergSourceOptions(explicit, {}), explicit);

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
