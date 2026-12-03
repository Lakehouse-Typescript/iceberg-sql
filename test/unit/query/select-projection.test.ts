import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSql } from '../../../src/parser/parse.ts';
import { selectRelation } from '../../../src/query/select/select.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import type { ColumnBatch } from '../../../src/table-source/source.ts';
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
      const batch: ColumnBatch = {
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
