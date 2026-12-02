import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Expr } from '../../../src/parser/ast.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import { joinInnerInputs } from '../../../src/query/join/join-order.ts';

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
