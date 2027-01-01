import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSql } from '../../../src/parser/parse.ts';
import { prepareSelect } from '../../../src/query/select/select-planner.ts';
import type { SelectStatement, SetStatement } from '../../../src/parser/ast.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import type { SqlColumnBatch } from '../../../src/index.ts';
import { setRelation } from '../../../src/session/set-operation.ts';

function values(): SelectStatement {
  return { type: 'values', values: [] };
}

function statement(all: boolean): SetStatement {
  return {
    type: 'set',
    operation: 'union',
    all,
    left: values(),
    right: values(),
  };
}

function relation(
  type: 'integer' | 'bigint',
  values: readonly (number | bigint)[],
): Relation {
  const vectors = [{
    get(index: number) {
      return values[index] ?? null;
    },
  }];
  return {
    columns: [{ name: 'n', type }],
    estimatedRows: values.length,
    plan: { operator: 'Scan' },
    async *rows() {
      for (const value of values) {
        yield [value];
      }
    },
    async *columnBatches() {
      yield { rowCount: values.length, vectors };
    },
  };
}

function batchValues(batch: SqlColumnBatch): bigint[] {
  const vector = batch.vectors[0];
  assert(vector);
  return Array.from({ length: batch.rowCount }, (_, index) => {
    const value = vector.get(index);
    if (typeof value !== 'bigint') {
      throw new TypeError('Expected a bigint set column');
    }
    return value;
  });
}

test('UNION ALL concatenates and promotes column batches', async () => {
  const left = relation('integer', [1, 2]);
  const right = relation('bigint', [3n]);
  const result = setRelation(statement(true), left, right);

  assert.equal(result.columns[0]?.type, 'bigint');
  assert(result.columnBatches);
  assert.deepEqual(
    (await Array.fromAsync(result.columnBatches())).flatMap(batchValues),
    [1n, 2n, 3n],
  );
  assert.equal(
    setRelation(statement(false), left, right).columnBatches,
    undefined,
  );
});

test('hash set operations work without memory and yield while indexing', async () => {
  const intersect: SetStatement = {
    ...statement(false),
    operation: 'intersect',
  };
  const withoutMemory = setRelation(
    intersect,
    relation('integer', [1, 2]),
    relation('integer', [2]),
  );
  assert.deepEqual(await Array.fromAsync(withoutMemory.rows()), [[2]]);

  const controller = new AbortController();
  const yielding = setRelation(
    intersect,
    relation('integer', [1023]),
    relation('integer', Array.from({ length: 1024 }, (_, index) => index)),
  );
  assert.deepEqual(
    await Array.fromAsync(yielding.rows(controller.signal)),
    [[1023]],
  );
});

test('aliased keys retain distinct estimates across union branches', () => {
  const input = relation('integer', [1, 1, 2]);
  const source: Relation = {
    ...input, columns: [{ name: 'n', type: 'integer', distinctValues: 2 }],
  };
  const query = parseSql('SELECT n AS key_id, n % 2 AS bucket FROM t');
  assert(query.type === 'select');
  const { columns } = prepareSelect(query, source, [], [], new Map(), 1_000);
  assert.equal(columns[0]?.distinctValues, 2);
  assert.equal(columns[1]?.distinctValues, undefined);
  const branch = { ...input, columns: columns.slice(0, 1) };
  const union = setRelation(statement(true), branch, branch);
  assert.equal(union.columns[0]?.distinctValues, 4);
  const unknown = setRelation(statement(true), branch, input);
  assert.equal(unknown.columns[0]?.distinctValues, undefined);
  const except = setRelation(
    { ...statement(false), operation: 'except' }, branch, branch,
  );
  assert.equal(except.columns[0]?.distinctValues, undefined);
});
