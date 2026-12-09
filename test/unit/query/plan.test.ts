import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  Column,
  SqlColumnBatch,
  ColumnVector,
  ScanRequest,
  TableProvider,
  TableProviderWithCapabilities,
} from '../../../src/table-source/source.ts';
import type { Relation, RowBatch } from '../../../src/query-plan/plan.ts';
import { resolveLimits } from '../../../src/runtime/limits.ts';
import { executionSignal } from '../../../src/runtime/working-memory.ts';
import { analyzePlan } from '../../../src/runtime/profile.ts';
import type { SqlRow } from '../../../src/values/values.ts';
import {
  filterBatch,
  flattenBatches,
  forEachRow,
  isAsyncIterable,
  lowerScan,
  materializeColumnBatches,
  transformBatches,
} from '../../../src/query-plan/plan.ts';

async function* batches<Input>(
  ...values: RowBatch<Input>[]
): AsyncGenerator<RowBatch<Input>, void, unknown> {
  yield* values;
}

test('filters and visits synchronous and asynchronous row batches', async () => {
  const syncFiltered = filterBatch([1, 2, 3], (value) => value > 1);
  if (isAsyncIterable(syncFiltered)) {
    assert.fail('Expected a synchronous filtered batch');
  }
  assert.deepEqual([...syncFiltered], [2, 3]);

  const filtered = filterBatch((async function* () {
    yield 1;
    yield 2;
    yield 3;
  })(), (value) => value % 2 === 1);
  if (!isAsyncIterable(filtered)) {
    assert.fail('Expected an asynchronous filtered batch');
  }
  assert.deepEqual(await Array.fromAsync(filtered), [1, 3]);

  const signaled = filterBatch((async function* () {
    yield 4;
    yield 5;
  })(), (value) => value === 5, new AbortController().signal);
  if (!isAsyncIterable(signaled)) {
    assert.fail('Expected an asynchronous filtered batch');
  }
  assert.deepEqual(await Array.fromAsync(signaled), [5]);

  const visited: SqlRow[] = [];
  await forEachRow(
    async function* () {
      yield [9];
      assert.fail('Rows should be skipped when batches are supplied');
    },
    batches<SqlRow>([[1], [2]], (async function* () {
      yield [3];
      yield [4];
    })()),
    (value) => visited.push(value),
  );
  await forEachRow(
    async function* () {
      yield [5];
      yield [6];
    },
    undefined,
    (value) => visited.push(value),
  );
  assert.deepEqual(visited, [[1], [2], [3], [4], [5], [6]]);

  assert.deepEqual(await Array.fromAsync(flattenBatches(
    batches<SqlRow>([[1], [2]], (async function* () {
      yield [3];
      yield [4];
    })()),
  )), [[1], [2], [3], [4]]);

  const signal = new AbortController().signal;
  const largeRows: SqlRow[] = Array.from(
    { length: 1_024 }, (_, index) => [index],
  );
  assert.equal((await Array.fromAsync(flattenBatches(
    batches<SqlRow>(largeRows, (async function* () {
      yield* largeRows;
    })()),
    signal,
  ))).length, 2_048);
});

test('transforms row batches with and without an abort signal', async () => {
  const transform = (batch: RowBatch<number>): RowBatch<string> => {
    if (isAsyncIterable(batch)) {
      return (async function* () {
        for await (const value of batch) {
          yield String(value);
        }
      })();
    }
    return [...batch].map(String);
  };
  const normal = await Array.fromAsync(transformBatches(
    batches([1, 2]), transform,
  ));
  assert.deepEqual(normal, [['1', '2']]);

  const signalled = await Array.fromAsync(transformBatches(
    batches((async function* () { yield 3; yield 4; })()),
    transform,
    new AbortController().signal,
  ));
  assert.deepEqual(signalled, [['3', '4']]);

  const chunked = await Array.fromAsync(transformBatches(
    batches(Array.from({ length: 1_024 }, (_, index) => index)),
    transform,
    new AbortController().signal,
  ));
  assert.equal(chunked.length, 1);
  const chunk = chunked[0];
  if (!chunk || isAsyncIterable(chunk)) {
    assert.fail('Expected a synchronous transformed chunk');
  }
  assert.equal([...chunk].length, 1_024);
});

test('materializes column batches across offsets and result limits', async () => {
  const vector = (values: number[]): ColumnVector => ({
    get(index: number) {
      return values[index] ?? null;
    },
  });
  async function* columnBatches(
    ...values: SqlColumnBatch[]
  ): AsyncGenerator<SqlColumnBatch, void, unknown> {
    yield* values;
  }
  const input = columnBatches(
    { rowCount: 2, vectors: [vector([1, 2])] },
    { rowCount: 3, vectors: [vector([3, 4, 5])] },
  );

  assert.deepEqual(await Array.fromAsync(
    materializeColumnBatches(input, undefined, 2, 2),
  ), [[[3], [4]]]);
  assert.deepEqual(await Array.fromAsync(
    materializeColumnBatches(columnBatches(
      { rowCount: 2, vectors: [vector([1, 2])] },
    ), undefined, 0, 0),
  ), []);

  const large = await Array.fromAsync(materializeColumnBatches(
    columnBatches({
      rowCount: 1_025,
      vectors: [vector(Array.from({ length: 1_025 }, (_, index) => index))],
    }),
    new AbortController().signal,
  ));
  const lengths: number[] = [];
  for (const batch of large) {
    if (isAsyncIterable(batch)) {
      let length = 0;
      for await (const _row of batch) {
        length++;
      }
      lengths.push(length);
    } else {
      lengths.push([...batch].length);
    }
  }
  assert.deepEqual(lengths, [1_024, 1]);
});

function lower(provider: TableProvider) {
  return lowerScan({
    provider,
    tableName: 'items',
    qualifier: 'items',
    columns: provider.columns,
    filter: { kind: 'none' },
    collectPartitions: () => true,
  }).relation;
}

test('rejects malformed scan batches', async () => {
  const columns: readonly Column[] = [{ name: 'n', type: 'integer' }];
  const wrongWidth: TableProvider = {
    columns,
    async *scan() {
      yield { rowCount: 1, vectors: [] };
    },
  };
  await assert.rejects(
    Array.fromAsync(lower(wrongWidth).rows()),
    {
      sqlCode: 'INVALID_RESPONSE',
      message: 'items returned a batch of the wrong width',
    },
  );

  const invalidCount: TableProvider = {
    columns,
    async *scan() {
      yield { rowCount: -1, vectors: [{ get: () => 1 }] };
    },
  };
  await assert.rejects(
    Array.fromAsync(lower(invalidCount).rows()),
    {
      sqlCode: 'INVALID_RESPONSE',
      message: 'items returned an invalid batch row count',
    },
  );

});

test('applies runtime filters and delegates exact counts to the provider', async () => {
  const columns: readonly Column[] = [{ name: 'n', type: 'integer' }];
  let predicate: unknown;
  const provider: TableProviderWithCapabilities = {
    columns,
    supportsPredicatePushdown: true,
    async *scan(request) {
      predicate = request.where;
      yield { rowCount: 0, vectors: [{ get: () => 1 }] };
    },
    async countRows(request) {
      predicate = request.where;
      return 3n;
    },
  };
  const relation: Relation = lower(provider);

  await Array.fromAsync(relation.columnBatches?.(undefined, [
    { column: 0, values: [2, 3] },
  ]) ?? []);
  assert.deepEqual(predicate, {
    op: 'in', column: ['n'], values: [2, 3],
  });
  assert.equal(await lowerScan({
    provider,
    tableName: 'items',
    qualifier: 'items',
    columns,
    filter: { kind: 'none' },
  }).countRows?.(), 3n);
});

test('runs and profiles a column partition scan', async () => {
  const columns: readonly Column[] = [{ name: 'n', type: 'integer' }];
  let partitionsCalled = 0;
  const provider: TableProviderWithCapabilities = {
    columns,
    exposesDecimalCoefficients: true,
    async *scan() {
      yield { rowCount: 0, vectors: [{ get: () => null }] };
    },
    async runColumnPartitions(request: ScanRequest) {
      partitionsCalled++;
      request.telemetry?.partitionRows?.(2n);
      request.telemetry?.dataFileObserver('part-1');
      request.telemetry?.readObserver('part-1', 12);
      return [];
    },
  };
  const scan = lowerScan({
    provider,
    tableName: 'items',
    qualifier: 'items',
    columns,
    filter: { kind: 'none' },
  }).relation;
  assert.deepEqual(await scan.runColumnPartitions?.(
    new URL('file:///worker.ts'), { partition: 'all' },
  ), []);
  assert.equal(partitionsCalled, 1);
  const limitedSignal = executionSignal(
    undefined,
    resolveLimits({ maxWorkingMemoryBytes: 1024 }),
  );
  assert.deepEqual(await scan.runColumnPartitions?.(
    new URL('file:///worker.ts'), { partition: 'all' }, limitedSignal,
  ), undefined);
  assert.equal(partitionsCalled, 1);

  const output: Relation = {
    columns: scan.columns,
    plan: { operator: 'Output', inputs: [scan.plan] },
    async *rows(signal) {
      const rows = await scan.runColumnPartitions?.<SqlRow>(
        new URL('file:///worker.ts'), { partition: 'all' }, signal, [],
      );
      yield* rows ?? [];
    },
  };

  const profile = await analyzePlan(output);
  const input = profile.inputs?.[0];
  assert.equal(profile.outputRows, 0n);
  assert.equal(partitionsCalled, 2);
  assert.equal(input?.operator, 'Scan');
  assert.equal(input?.outputRows, 2n);
  assert.equal(input?.loops, 1n);
  assert.equal(input?.filesRead, 1n);
  assert.equal(input?.bytesRead, 12n);
});
