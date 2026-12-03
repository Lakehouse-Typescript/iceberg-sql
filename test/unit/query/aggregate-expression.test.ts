import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Expr, ExprCall } from '../../../src/parser/ast.ts';
import { requireValue } from '../../../src/shared/require-value.ts';
import {
  expressionColumnSlots,
  shareArithmetic,
} from '../../../src/query/aggregate/aggregate-expression.ts';
import type {
  ExpressionContext,
  SubqueryExpression,
} from '../../../src/expression/expression.ts';

function addIdOne(): Expr {
  return {
    type: 'binary',
    op: '+',
    left: { type: 'ref', name: 'id' },
    right: { type: 'integer', value: '1' },
  };
}

function aggregate(argument: Expr): ExprCall {
  return { type: 'call', function: { name: 'sum' }, args: [argument] };
}

const context: ExpressionContext = {
  columns: [{ name: 'id', type: 'integer' }],
  parameters: [],
};

test('shares repeated pure arithmetic across aggregate inputs', () => {
  const first = aggregate(addIdOne());
  const second = aggregate(addIdOne());
  const shared = shareArithmetic([first, second], context);
  const firstInput = requireValue(first.args[0], 'Missing first argument');
  const secondInput = requireValue(second.args[0], 'Missing second argument');
  const evaluateFirst = requireValue(
    shared.computed?.get(firstInput), 'Missing shared arithmetic evaluator',
  );
  const evaluateSecond = requireValue(
    shared.computed?.get(secondInput), 'Missing shared arithmetic evaluator',
  );

  assert.equal(evaluateFirst, evaluateSecond);
  const row = [4];
  assert.equal(evaluateFirst(row), 5);
  assert.equal(evaluateSecond(row), 5);
  assert.equal(evaluateFirst([9]), 10);
});

test('skips arithmetic already handled by computed or subquery expressions', () => {
  const expression = addIdOne();
  const evaluate = () => 99;
  const computed = new Map([[expression, evaluate]]);
  const alreadyComputed = shareArithmetic(
    [aggregate(expression)], { ...context, computed },
  );
  assert.equal(alreadyComputed.computed?.get(expression), evaluate);

  const subquery: SubqueryExpression = {
    type: 'integer',
    outerExpressions: [],
    compile: () => () => 7,
    async prepare() {
      return 7;
    },
  };
  const subqueries = new Map<Expr, SubqueryExpression>([
    [expression, subquery],
  ]);
  const alreadyPrepared = shareArithmetic(
    [aggregate(expression)], { ...context, subqueries },
  );
  assert.equal(alreadyPrepared.computed?.has(expression), false);

  const referenced: Expr = { type: 'ref', name: 'id' };
  const impure: Expr = {
    type: 'binary',
    op: '+',
    left: referenced,
    right: { type: 'integer', value: '1' },
  };
  shareArithmetic([aggregate(impure)], {
    ...context,
    subqueries: new Map([[referenced, subquery]]),
  });
  shareArithmetic([aggregate({
    type: 'binary',
    op: '/',
    left: addIdOne(),
    right: { type: 'integer', value: '2' },
  })], context);
  shareArithmetic([aggregate({ type: 'parameter', name: '$1' })], context);
});

test('collects expression slots unless cached evaluators can change them', () => {
  const id: Expr = { type: 'ref', name: 'id' };
  assert.deepEqual(expressionColumnSlots([id, { ...id }], context), [0]);
  assert.deepEqual(expressionColumnSlots([{
    type: 'binary',
    op: '+',
    left: id,
    right: { type: 'integer', value: '1' },
  }], context), [0]);
  assert.deepEqual(expressionColumnSlots([{
    type: 'ref', name: 'date_text', dateFallback: 'date',
  }], { columns: [], parameters: [] }), []);
  assert.deepEqual(expressionColumnSlots([{
    type: 'ref', name: 'id', dateFallback: 'date',
  }], context), [0]);

  const computed = new Map<Expr, (row: readonly unknown[]) => number>([
    [id, () => 1],
  ]);
  assert.equal(
    expressionColumnSlots([id], { ...context, computed }),
    undefined,
  );

  const subquery: SubqueryExpression = {
    type: 'integer',
    outerExpressions: [],
    compile: () => () => 7,
    async prepare() {
      return 7;
    },
  };
  assert.equal(
    expressionColumnSlots([id], {
      ...context,
      subqueries: new Map([[id, subquery]]),
    }),
    undefined,
  );
});
