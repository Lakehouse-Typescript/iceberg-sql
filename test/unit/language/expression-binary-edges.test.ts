import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindBinary } from '../../../src/expression/expression-binary.ts';
import { compileExpression } from '../../../src/expression/expression.ts';
import type { Expr } from '../../../src/parser/ast.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import type { SqlRow, SqlType, SqlValue } from '../../../src/values/values.ts';
import { decimal } from '../../../src/values/values.ts';

function expression(sql: string): Expr {
  const statement = parseSql(`SELECT ${sql}`);
  if (statement.type !== 'select') {
    throw new Error('Expected a SELECT expression');
  }
  const selected = statement.columns[0]?.expr;
  if (!selected) {
    throw new Error('Missing selected expression');
  }
  return selected;
}

function evaluate(sql: string, columns: readonly ScopeColumn[] = []) {
  return compileExpression(expression(sql), { columns, parameters: [] });
}

test('evaluates IN edge cases and rejects malformed binary shapes', () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'value', type: 'integer' },
    { name: 'candidate', type: 'integer' },
  ];
  const included = evaluate('value IN (candidate)', columns);
  const excluded = evaluate('value NOT IN (candidate)', columns);
  assert.equal(included([1, null]), null);
  assert.equal(included([2, 3]), false);
  assert.equal(included([null, 3]), null);
  assert.equal(excluded([2, 3]), true);

  const invalidConstant = evaluate("1 IN ('bad')");
  assert.throws(() => invalidConstant([]), { sqlCode: 'INVALID_ARGUMENT' });

  const empty = (op: 'IN' | 'NOT IN') => compileExpression({
    type: 'binary',
    op,
    left: { type: 'integer', value: '1' },
    right: { type: 'list', expressions: [] },
  }, { columns: [], parameters: [] })([]);
  assert.equal(empty('IN'), false);
  assert.equal(empty('NOT IN'), true);

  const compile = (_expression: Expr) => (_row: SqlRow): SqlValue => 1;
  const typeOf = (_expression: Expr): SqlType => 'integer';
  const membership: Extract<Expr, { type: 'binary' }> = {
    type: 'binary',
    op: 'IN',
    left: { type: 'integer', value: '1' },
    right: { type: 'ref', name: 'value' },
  };
  assert.throws(() => bindBinary(
    membership, compile, typeOf, [], () => undefined, () => false,
  ), { sqlCode: 'INTERNAL_ERROR' });

  const unsupported: Extract<Expr, { type: 'binary' }> = {
    type: 'binary',
    op: '+',
    left: { type: 'integer', value: '1' },
    right: { type: 'integer', value: '2' },
  };
  Object.defineProperty(unsupported, 'op', { value: 'UNSUPPORTED' });
  assert.throws(() => bindBinary(
    unsupported, compile, typeOf, [], () => undefined, () => false,
  ), /Unsupported binary operator: UNSUPPORTED/);
});

test('caches decimal arithmetic results and handles mixed scales and values', () => {
  const add = evaluate('amount + 1.00', [
    { name: 'amount', type: 'decimal' },
  ]);
  assert.deepEqual(add([decimal('1.00')]), decimal('2.00'));
  assert.deepEqual(add([decimal('1.00')]), decimal('2.00'));
  assert.deepEqual(add([decimal('2.0')]), decimal('3.00'));
  assert.deepEqual(add([3]), decimal('4.00'));

  const unique = Array.from({ length: 65 }, (_, value) =>
    decimal(BigInt(value * 100), 2),
  );
  assert.equal(unique.map((value) => add([value])).length, 65);
  assert.deepEqual(add([unique[0] ?? decimal(0n)]), decimal('1.00'));
});

test('compares date operands without widening them to another type', () => {
  const literalComparisons: readonly (readonly [string, boolean])[] = [
    ["DATE '2024-02-28' < DATE '2024-02-29'", true],
    ["DATE '2024-02-29' = DATE '2024-02-29'", true],
    ["DATE '2024-03-01' > DATE '2024-02-29'", true],
    ["DATE '2024-02-29' != DATE '2024-02-28'", true],
    ["DATE '2024-02-28' <= DATE '2024-02-29'", true],
    ["DATE '2024-02-29' >= DATE '2024-02-29'", true],
  ];
  for (const [sql, expected] of literalComparisons) {
    assert.equal(evaluate(sql)([]), expected);
  }
  assert.equal(evaluate("CAST(NULL AS DATE) < DATE '2024-02-29'")([]), null);

  const columns: readonly ScopeColumn[] = [
    { name: 'earlier', type: 'date' },
    { name: 'later', type: 'date' },
  ];
  const rowComparisons: readonly (
    readonly [string, string, string, boolean]
  )[] = [
    ['=', '2024-02-29', '2024-02-29', true],
    ['!=', '2024-02-29', '2024-02-28', true],
    ['<', '2024-02-28', '2024-02-29', true],
    ['<=', '2024-02-28', '2024-02-29', true],
    ['>', '2024-03-01', '2024-02-28', true],
    ['>=', '2024-02-29', '2024-02-29', true],
  ];
  for (const [op, earlier, later, expected] of rowComparisons) {
    assert.equal(
      evaluate(`earlier ${op} later`, columns)([earlier, later]),
      expected,
    );
  }
  assert.equal(evaluate('2 <= 3')([]), true);
});
