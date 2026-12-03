import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Expr } from '../../../src/parser/ast.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import { joinInnerInputs } from '../../../src/query/join/join-order.ts';
import { flattenBatches } from '../../../src/query-plan/plan.ts';

function input(name: string, estimatedRows: number): Relation {
  const column: ScopeColumn = {
    name: 'id',
    qualifier: name,
    type: 'integer',
    distinctValues: 1,
  };
  return {
    columns: [column],
    estimatedRows,
    plan: { operator: 'Values' },
    async *rows() {
      yield [1];
    },
  };
}

function equality(left: string, right: string): Expr {
  return {
    type: 'binary',
    op: '=',
    left: { type: 'ref', name: 'id', table: { name: left } },
    right: { type: 'ref', name: 'id', table: { name: right } },
  };
}

test('greedily orders more than eight inputs and restores their column order', async () => {
  const names = ['t0', 't8', 't1', 't2', 't3', 't4', 't5', 't6', 't7'];
  const relations = names.map((name, index) =>
    input(name, index < 2 ? index + 1 : index * 10),
  );
  const conditions = Array.from({ length: 7 }, (_, index) =>
    equality(`t${index}`, `t${index + 1}`),
  );

  const joined = joinInnerInputs(relations, conditions, []);
  assert.deepEqual(joined.columns.map(({ qualifier }) => qualifier), names);
  assert.deepEqual(await Array.fromAsync(joined.rows()), [[
    1, 1, 1, 1, 1, 1, 1, 1, 1,
  ]]);
});

test('keeps the planner selected order when requested', async () => {
  const relations = [input('left', 1), input('right', 1)];
  const joined = joinInnerInputs(
    relations,
    [equality('left', 'right')],
    [],
    false,
  );

  assert.equal(joined.columns.length, 2);
  assert.deepEqual(await Array.fromAsync(joined.rows()), [[1, 1]]);
});

test('remaps runtime filters across reordered join batches', async () => {
  const batchInput = (
    name: string,
    payload: number,
    distinctValues: number,
  ): Relation => {
    const columns: readonly ScopeColumn[] = [
      {
        name: 'id', qualifier: name, type: 'integer', distinctValues,
      },
      {
        name: 'payload', qualifier: name, type: 'integer', distinctValues,
      },
    ];
    const row = [1, payload];
    return {
      columns,
      estimatedRows: 1_000,
      plan: { operator: 'Values' },
      async *rows() {
        yield row;
      },
      async *batches() {
        yield [row];
      },
    };
  };
  const joined = joinInnerInputs(
    [batchInput('a', 11, 1_000), batchInput('b', 21, 1_000),
      batchInput('c', 31, 1)],
    [equality('a', 'c')],
    [],
  );
  assert.deepEqual(
    joined.columns.map(({ qualifier, name }) => [qualifier, name]),
    [
      ['a', 'id'], ['a', 'payload'],
      ['b', 'id'], ['b', 'payload'],
      ['c', 'id'], ['c', 'payload'],
    ],
  );
  assert(joined.batches);

  assert.deepEqual(await Array.fromAsync(flattenBatches(
    joined.batches(undefined, [{ column: 1, values: [11] }]),
  )), [[1, 11, 1, 21, 1, 31]]);
});
