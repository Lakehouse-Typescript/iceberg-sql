import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memorySource, SqlSession } from '../../../src/index.ts';

const table = memorySource(
  [{ name: 'id', type: 'integer' }], [[1], [2], [3], [4], [5]],
);
const sql = 'SELECT id FROM items';

test('borrowed batches close early without reading ahead', async () => {
  let closed = false;
  let reads = 0;
  const db = new SqlSession().register('items', {
    columns: table.columns,
    async *scan() {
      try {
        yield {
          rowCount: 5,
          vectors: [{ get(i: number) {reads++; return i;} }],
        };
        throw new Error('Requested another batch');
      } finally {
        closed = true;
      }
    },
  });
  const { columns, batches } = await db.streamBatches(sql, { batchSize: 2 });
  assert.equal(columns[0]?.name, 'id');
  const first = await batches.next();
  assert(!first.done);
  assert.equal(first.value.rowCount, 2);
  assert.equal(reads, 0);
  assert.equal(first.value.vectors[0]?.get(1), 1);
  assert.throws(() => first.value.vectors[0]?.get(2), RangeError);
  const second = await batches.next();
  assert(!second.done);
  assert.equal(second.value.vectors[0]?.get(0), 2);
  await batches.return();
  assert(closed);
  assert.equal(reads, 2);
});

test('owned batches survive buffer reuse and chunk ordered rows', async () => {
  const db = new SqlSession().register('items', {
    columns: table.columns,
    async *scan() {
      const values = [1, 2];
      const vectors = [{ get: (i: number) => values[i] ?? null }];
      yield { rowCount: 2, vectors };
      values.reverse();
      yield { rowCount: 2, vectors };
    },
  });
  const { batches } = await db.streamBatches(sql, { copy: true });
  const saved = await Array.fromAsync(batches);
  assert.deepEqual(saved.map(b => b.vectors[0]?.get(0)), [1, 2]);
  const ordered = await new SqlSession().register('items', table)
    .streamBatches(sql + ' ORDER BY id DESC', { batchSize: 2, copy: true });
  const pages = await Array.fromAsync(ordered.batches);
  assert.deepEqual(pages.map(b => b.rowCount), [2, 2, 1]);
  assert.deepEqual(pages.map(b => b.vectors[0]?.get(0)), [5, 3, 1]);
});

test('batch streams enforce result and working memory limits', async () => {
  const db = new SqlSession({
    access: 'restricted', limits: { maxResultRows: 2 },
  }).register('items', table);
  for (const query of [sql, sql + ' ORDER BY id DESC']) {
    const { batches } = await db.streamBatches(query, { maxResultRows: 4 });
    const first = await batches.next();
    assert(!first.done);
    assert.equal(first.value.rowCount, 2);
    await assert.rejects(batches.next(), { limitName: 'maxResultRows' });
  }
  const bounded = new SqlSession({ limits: { maxWorkingMemoryBytes: 1 } })
    .register('items', table);
  const { batches } = await bounded.streamBatches(sql, { copy: true });
  await assert.rejects(batches.next(), { limitName: 'maxWorkingMemoryBytes' });
  await assert.rejects(db.streamBatches(sql, { batchSize: 0 }), {
    sqlCode: 'INVALID_ARGUMENT',
  });
});

test('aborting closes the source before another batch', async () => {
  const controller = new AbortController();
  let closed = false;
  const db = new SqlSession().register('items', {
    columns: table.columns,
    async *scan() {
      try {
        yield { rowCount: 1, vectors: [{ get: () => 1 }] };
        assert.fail('read past cancellation');
      } finally {
        closed = true;
      }
    },
  });
  const { batches } = await db.streamBatches(sql, {
    signal: controller.signal,
  });
  await batches.next();
  controller.abort(new Error('cancelled'));
  await assert.rejects(batches.next(), /cancelled/);
  assert(closed);
});
