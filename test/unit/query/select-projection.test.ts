import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSql } from '../../../src/parser/parse.ts';
import { selectRelation } from '../../../src/query/select/select.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import type { SqlColumnBatch } from '../../../src/index.ts';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import type { SqlRow, SqlValue } from '../../../src/values/values.ts';

function statement(sql: string) {
  const parsed = parseSql(sql);
  if (parsed.type !== 'select') {
    throw new Error('Expected a SELECT statement');
  }
  return parsed;
}

async function* rowStream(...rows: SqlRow[]) {
  yield* rows;
}

function select(sql: string, source: Relation): Relation {
  return selectRelation(
    statement(sql), { source, residual: [] }, [], new Map(), true, 100_000,
  );
}

function source(overrides: Partial<Relation> = {}): Relation {
  const columns: readonly ScopeColumn[] = [
    { name: 'id', qualifier: 't', type: 'integer' },
  ];
  return {
    columns,
    plan: { operator: 'Scan' },
    rows: () => rowStream([null], [1]),
    ...overrides,
  };
}

test('projects SQL nulls and short-circuits zero limits', async () => {
  const input = source({ projectSlots: () => source() });
  assert.deepEqual(
    await Array.fromAsync(select('SELECT id FROM t', input).rows()),
    [[null], [1]],
  );
  assert.deepEqual(
    await Array.fromAsync(select('SELECT id FROM t LIMIT 0', input).rows()),
    [],
  );

  const columnInput = source({
    async *columnBatches() {
      const values: readonly SqlValue[] = [null, 1];
      yield {
        rowCount: values.length,
        vectors: [{ get: (index: number) => values[index] ?? null }],
      };
    },
  });
  assert.deepEqual(
    await Array.fromAsync(
      select('SELECT id FROM t LIMIT 1', columnInput).rows(),
    ),
    [[null]],
  );
});

test('projects computed column batches with cached rows and null values', async () => {
  const input = source({
    async *columnBatches() {
      const values: readonly SqlValue[] = [1, null];
      const batch: SqlColumnBatch = {
        rowCount: values.length,
        vectors: [{ get: (index) => values[index] ?? null }],
      };
      yield batch;
    },
  });
  const result = select('SELECT id + 1 FROM t', input);
  assert(result.columnBatches);
  const batches = result.columnBatches();
  const first = await batches[Symbol.asyncIterator]().next();
  assert.equal(first.done, false);
  if (first.done) {
    return;
  }
  const vector = first.value.vectors[0];
  assert(vector);
  assert.equal(vector.get(0), 2);
  assert.equal(vector.get(0), 2);
  assert.equal(vector.get(1), null);
});

test('keeps empty computed column batches empty', async () => {
  const input = source({
    async *columnBatches() {
      yield* [];
    },
  });
  const result = select('SELECT id + 1 FROM t', input);
  assert(result.columnBatches);
  assert.deepEqual(await Array.fromAsync(result.columnBatches()), []);
});

test('filters direct projections in columns without reading rejected payloads', async () => {
  const query = statement('SELECT id FROM t WHERE flag = 1');
  assert(query.where);
  const reads: number[] = [];
  const input = source({
    columns: [
      { name: 'id', qualifier: 't', type: 'integer' },
      { name: 'flag', qualifier: 't', type: 'integer' },
    ],
    rows() { throw new Error('Unexpected row scan'); },
    async *columnBatches() {
      yield {
        rowCount: 4,
        vectors: [
          { get(index: number) { reads.push(index); return index; } },
          { get: (index: number) => [1, null, 0, 1][index] ?? null },
        ],
      };
    },
  });
  const result = selectRelation(
    query, { source: input, residual: [query.where] },
    [], new Map(), true, 100_000,
  );
  assert(result.columnBatches);
  assert.deepEqual(await Array.fromAsync(result.rows()), [[0], [3]]);
  assert.deepEqual(reads, [0, 3]);
});

test('filtered pages read only matching payloads and stop at the limit', async () => {
  const query = statement(
    'SELECT id FROM t WHERE flag BETWEEN 1 AND 2 LIMIT 1 OFFSET 1',
  );
  assert(query.where);
  const reads: number[] = [];
  const input = source({
    columns: [
      { name: 'id', qualifier: 't', type: 'integer' },
      { name: 'flag', qualifier: 't', type: 'integer' },
    ],
    rows() { throw new Error('Unexpected row scan'); },
    async *columnBatches() {
      for (const start of [0, 3]) {
        yield {
          rowCount: 3,
          vectors: [
            { get(i: number) { reads.push(start + i); return start + i; } },
            { get(i: number) {
              if (start + i > 4) {throw new Error('Read past the limit');}
              return [null, 1, 3, 0, 2][start + i] ?? null;
            } },
          ],
        };
      }
      throw new Error('Requested another batch');
    },
  });
  const result = selectRelation(
    query, { source: input, residual: [query.where] },
    [], new Map(), true, 100_000,
  );
  assert.deepEqual(await Array.fromAsync(result.rows()), [[4]]);
  assert.deepEqual(reads, [4]);
});

test('computed projections read referenced vectors on demand', async () => {
  const reads: number[] = [];
  const input = source({
    columns: [
      { name: 'id', qualifier: 't', type: 'integer' },
      { name: 'unused', qualifier: 't', type: 'integer' },
    ],
    rows() {throw new Error('Unexpected row scan');},
    async *columnBatches() {
      yield {
        rowCount: 2,
        vectors: [
          { get(i: number) {reads.push(i); return i === 0 ? 3 : null;} },
          { get() {throw new Error('Unused vector');} },
        ],
      };
    },
  });
  const result = select(
    'SELECT id + 1, CASE WHEN id IS NULL THEN 0 ELSE id END FROM t', input,
  );
  assert(result.columnBatches);
  const [batch] = await Array.fromAsync(result.columnBatches());
  assert(batch);
  const vector = batch.vectors[0];
  assert(vector);
  assert.deepEqual(reads, []);
  assert.equal(vector.get(1), null);
  assert.equal(vector.get(1), null);
  assert.deepEqual(reads, [1]);
  assert.deepEqual(await Array.fromAsync(result.rows()), [[4, 3], [null, 0]]);
});

test('filters computed projections before reading payload vectors', async () => {
  const query = statement('SELECT id + 1 FROM t WHERE flag = 1');
  assert(query.where);
  const reads: number[] = [];
  const input = source({
    columns: [
      { name: 'id', qualifier: 't', type: 'integer' },
      { name: 'flag', qualifier: 't', type: 'integer' },
    ],
    rows() { throw new Error('Unexpected row scan'); },
    async *columnBatches() {
      yield {
        rowCount: 4,
        vectors: [
          { get(index: number) { reads.push(index); return index; } },
          { get: (index: number) => [1, null, 0, 1][index] ?? null },
        ],
      };
    },
  });
  const result = selectRelation(
    query, { source: input, residual: [query.where] },
    [], new Map(), true, 100_000,
  );
  assert(result.columnBatches);
  assert.deepEqual(await Array.fromAsync(result.rows()), [[1], [4]]);
  assert.deepEqual(reads, [0, 3]);
});

test('pages computed columns across filtered batches without over-reading', async () => {
  const query = statement(
    'SELECT id + 10 FROM t WHERE flag BETWEEN 1 AND 2 LIMIT 1 OFFSET 1',
  );
  assert(query.where);
  const reads: number[] = [];
  const input = source({
    columns: [
      { name: 'id', qualifier: 't', type: 'integer' },
      { name: 'flag', qualifier: 't', type: 'integer' },
    ],
    rows() { throw new Error('Unexpected row scan'); },
    async *columnBatches() {
      for (const start of [0, 3]) {
        yield {
          rowCount: 3,
          vectors: [
            { get(i: number) { reads.push(start + i); return start + i; } },
            { get(i: number) {
              if (start + i > 4) {throw new Error('Read past the limit');}
              return [null, 1, 3, 0, 2][start + i] ?? null;
            } },
          ],
        };
      }
      throw new Error('Requested another batch');
    },
  });
  const result = selectRelation(
    query, { source: input, residual: [query.where] },
    [], new Map(), true, 100_000,
  );
  assert.deepEqual(await Array.fromAsync(result.rows()), [[14]]);
  assert.deepEqual(reads, [1, 4]);
  reads.length = 0;
  assert(result.columnBatches);
  for await (const batch of result.columnBatches()) {
    assert.equal(batch.rowCount, 1);
    assert.equal(batch.vectors[0]?.get(0), 14);
  }
  assert.deepEqual(reads, [1, 4]);
});

test('computed limits avoid zero scans and preserve errors in skipped rows', async () => {
  let scans = 0;
  const input = source({
    rows() { throw new Error('Unexpected row scan'); },
    async *columnBatches() {
      scans++;
      yield { rowCount: 2, vectors: [{ get(i) {
        if (!i) {throw new Error('Skipped projection failed');}
        return 7;
      } }] };
    },
  });
  const empty = select('SELECT id + 1 FROM t LIMIT 0', input);
  assert(empty.columnBatches);
  assert.deepEqual(await Array.fromAsync(empty.rows()), []);
  assert.deepEqual(await Array.fromAsync(empty.columnBatches()), []);
  assert.equal(scans, 0);
  const result = select('SELECT id + 1 FROM t LIMIT 1 OFFSET 1', input);
  assert(result.columnBatches);
  await assert.rejects(
    Array.fromAsync(result.rows()),
    /Skipped projection failed/,
  );
  await assert.rejects(
    Array.fromAsync(result.columnBatches()),
    /Skipped projection failed/,
  );
});

test('column DISTINCT pages unique computed values and copies accepted rows', async () => {
  const query = statement(
    'SELECT DISTINCT id + 1 FROM t WHERE flag = 1 LIMIT 2 OFFSET 1',
  );
  assert(query.where);
  const input = source({
    columns: [
      { name: 'id', qualifier: 't', type: 'integer' },
      { name: 'flag', qualifier: 't', type: 'integer' },
    ],
    rows() { throw new Error('Unexpected row scan'); },
    async *columnBatches() {
      for (const values of [[1, 1, 2], [2, 3, 4]]) {
        yield {
          rowCount: values.length,
          vectors: [
            { get: i => values[i] ?? null },
            { get(i) {
              if (values[i] === 4) {throw new Error('Read past unique limit');}
              return 1;
            } },
          ],
        };
      }
      throw new Error('Unexpected extra batch');
    },
  });
  const result = selectRelation(
    query, { source: input, residual: [query.where] },
    [], new Map(), true, 100_000,
  );
  assert.deepEqual(await Array.fromAsync(result.rows()), [[3], [4]]);
});

test('column DISTINCT preserves nulls and normalizes signed zero', async () => {
  const input = source({
    rows() { throw new Error('Unexpected row scan'); },
    async *columnBatches() {
      yield {
        rowCount: 5,
        vectors: [{ get: i => [-0, null, 0, null, 2][i] ?? null }],
      };
    },
  });
  const result = select('SELECT DISTINCT id FROM t', input);
  assert.deepEqual(await Array.fromAsync(result.rows()), [[0], [null], [2]]);
});
