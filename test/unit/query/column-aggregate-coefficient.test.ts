import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSql } from '../../../src/parser/parse.ts';
import type { Expr } from '../../../src/parser/ast.ts';
import {
  coefficient,
  compact,
  compileDecimalColumn,
  exactArithmetic,
  rowCoefficient,
} from '../../../src/query/aggregate/column-aggregate-coefficient.ts';
import type { ColumnVector } from '../../../src/table-source/source.ts';
import type {
  ExpressionContext,
  ScopeColumn,
  SubqueryExpression,
} from '../../../src/expression/expression.ts';
import type { SqlRow, SqlValue } from '../../../src/values/values.ts';
import { decimal } from '../../../src/values/values.ts';

function expression(sql: string): Expr {
  const statement = parseSql(`SELECT ${sql}`);
  if (statement.type !== 'select') {
    throw new Error('Expected a SELECT expression');
  }
  const result = statement.columns[0]?.expr;
  if (!result) {
    throw new Error('Missing selected expression');
  }
  return result;
}

function context(columns: readonly ScopeColumn[]): ExpressionContext {
  return { columns, parameters: [] };
}

function coefficientVector(
  values: readonly (bigint | null)[],
  scale: number,
  reads: number[] = [],
): ColumnVector {
  return {
    get(index) {
      const value = values[index];
      return value === null || value === undefined
        ? null
        : decimal(value, scale);
    },
    decimalCoefficient(index) {
      reads.push(index);
      return values[index] ?? null;
    },
  };
}

const decimalColumns: readonly ScopeColumn[] = [
  { name: 'amount', type: 'decimal', icebergType: 'decimal(8,2)' },
];

test('reads exact row coefficients from literals and numeric columns', () => {
  const amount = rowCoefficient(
    expression('amount'), context(decimalColumns),
  );
  assert(amount);
  assert.equal(amount.scale, 2);
  assert.equal(amount.read([decimal('1.20')]), 120);
  assert.equal(amount.read([decimal('1.2')]), 120);
  assert.equal(amount.read([null]), null);

  const numeric = rowCoefficient(expression('1.230'), context([]));
  assert(numeric);
  assert.equal(numeric.scale, 3);
  assert.equal(numeric.read([]), 1230);

  const integer = rowCoefficient(
    expression('9007199254740993'), context([]),
  );
  assert(integer);
  assert.equal(integer.read([]), 9007199254740993n);

  const integralColumns: readonly ScopeColumn[] = [
    { name: 'small', type: 'integer' },
    { name: 'wide', type: 'bigint' },
  ];
  const small = rowCoefficient(
    expression('small'), context(integralColumns),
  );
  const wide = rowCoefficient(
    expression('wide'), context(integralColumns),
  );
  assert(small && wide);
  assert.equal(small.read([12]), 12);
  assert.throws(() => small.read([Number.MAX_SAFE_INTEGER + 1]), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Expected an exact integer',
  });
  assert.equal(wide.read([null, 9007199254740993n]), 9007199254740993n);
  assert.equal(wide.read([null, null]), null);
});

test('evaluates row arithmetic at the inferred scale and reports overflow', () => {
  const expressionContext = context(decimalColumns);
  const expressions: readonly (readonly [string, number, number])[] = [
    ['amount + 1.25', 245, 2],
    ['amount - 0.25', 95, 2],
    ['amount * 1.50', 18000, 4],
  ];
  for (const [sql, expected, scale] of expressions) {
    const result = rowCoefficient(expression(sql), expressionContext);
    assert(result);
    assert.equal(result.scale, scale);
    assert.equal(result.read([decimal('1.20')]), expected);
  }
  const nullable = rowCoefficient(
    expression('amount + 1.00'), expressionContext,
  );
  assert(nullable);
  assert.equal(nullable.read([null]), null);

  const widerScale = rowCoefficient(
    expression('amount + 1.234'), expressionContext,
  );
  assert(widerScale);
  assert.equal(widerScale.scale, 3);
  assert.equal(widerScale.read([decimal('1.2')]), 2434);
  assert.equal(widerScale.read([null]), null);

  const scaledLiteralColumns: readonly ScopeColumn[] = [
    { name: 'amount', type: 'decimal', icebergType: 'decimal(8,3)' },
  ];
  const scaledLiteral = rowCoefficient(
    expression('amount + 1.2'), context(scaledLiteralColumns),
  );
  assert(scaledLiteral);
  assert.equal(scaledLiteral.read([decimal('1.234')]), 2434);

  const narrowColumns: readonly ScopeColumn[] = [
    { name: 'amount', type: 'decimal', icebergType: 'decimal(3,1)' },
  ];
  const overflow = rowCoefficient(
    expression('amount + 1.0'), context(narrowColumns),
  );
  assert(overflow);
  assert.throws(() => overflow.read([decimal('999.0')]), {
    sqlCode: 'NUMERIC_OUT_OF_RANGE',
  });
  assert.throws(() => overflow.read([decimal(`${'9'.repeat(38)}.0`)]), {
    sqlCode: 'NUMERIC_OUT_OF_RANGE',
  });
});

test('binds column decimal coefficients, compacts small values, and caches reads', () => {
  const reads: number[] = [];
  const vectors = [coefficientVector([120n, null], 2, reads)];
  const expressionContext = context(decimalColumns);
  const amountExpression = expression('amount');
  const amount = coefficient(amountExpression, expressionContext);
  assert(amount);
  assert.equal(amount.scale, 2);
  assert.equal(amount.read(vectors, 0), 120);
  assert.equal(amount.read(vectors, 1), null);
  assert.equal(coefficient(amountExpression, expressionContext), amount);

  const first = amount.bind(vectors);
  const second = amount.bind(vectors);
  assert.equal(first, second);
  assert.equal(first(0), 120);
  assert.equal(second(0), 120);
  assert.equal(first(1), null);
  assert.deepEqual(reads, [0, 1, 0, 1]);

  const wideContext = context([
    { name: 'amount', type: 'decimal', icebergType: 'decimal(20,2)' },
  ]);
  const wide = coefficient(expression('amount'), wideContext);
  assert(wide);
  const wideVectors = [coefficientVector([9007199254740993n], 2)];
  assert.equal(wide.read(wideVectors, 0), 9007199254740993n);
  assert.equal(wide.bind?.(wideVectors)?.(0), 9007199254740993n);

  const scaledSum = coefficient(
    expression('amount + 1.234'), expressionContext,
  );
  assert(scaledSum);
  assert.equal(scaledSum.scale, 3);
  assert.equal(scaledSum.read(vectors, 0), 2434);
  assert.equal(scaledSum.read(vectors, 1), null);
  const readScaledSum = scaledSum.bind?.(vectors);
  assert(readScaledSum);
  assert.equal(readScaledSum(0), 2434);
  assert.equal(readScaledSum(1), null);

  const scaledLiteral = coefficient(
    expression('amount + 1.2'), expressionContext,
  );
  assert(scaledLiteral);
  assert.equal(scaledLiteral.bind?.(vectors)?.(0), 240);

  const product = coefficient(expression('amount * 1.50'), expressionContext);
  assert(product);
  assert.equal(product.scale, 4);
  assert.equal(product.read(vectors, 0), 18_000);
  assert.equal(product.bind?.(vectors)?.(0), 18_000);
});

test('compiles decimal column expressions and preserves exact integer arithmetic', () => {
  const expressionContext = context(decimalColumns);
  const expressions: readonly (readonly [string, SqlValue])[] = [
    ['amount + 1.25', decimal('2.45')],
    ['amount - 0.25', decimal('0.95')],
    ['amount * 1.50', decimal('1.8000')],
  ];
  for (const [sql, expected] of expressions) {
    const compiled = compileDecimalColumn(expression(sql), expressionContext);
    assert(compiled);
    assert.deepEqual(compiled({
      vectors: [coefficientVector([120n], 2)], index: 0,
    }), expected);
  }
  const nullResult = compileDecimalColumn(
    expression('amount + 1.25'), expressionContext,
  );
  assert(nullResult);
  assert.equal(nullResult({
    vectors: [coefficientVector([null], 2)], index: 0,
  }), null);
  const higherScale = compileDecimalColumn(
    expression('amount + 1.234'), expressionContext,
  );
  assert(higherScale);
  assert.deepEqual(higherScale({
    vectors: [coefficientVector([120n], 2)], index: 0,
  }), decimal('2.434'));

  const scaledLiteral = compileDecimalColumn(
    expression('amount + 1.2'),
    context([
      { name: 'amount', type: 'decimal', icebergType: 'decimal(8,3)' },
    ]),
  );
  assert(scaledLiteral);
  assert.deepEqual(scaledLiteral({
    vectors: [coefficientVector([1234n], 3)], index: 0,
  }), decimal('2.434'));

  assert.equal(compact(9007199254740991n), 9007199254740991);
  assert.equal(compact(9007199254740993n), 9007199254740993n);
  assert.equal(exactArithmetic('+')(1, 2), 3);
  assert.equal(exactArithmetic('-')(8, 3), 5);
  assert.equal(exactArithmetic('*')(4, 5), 20);
  assert.equal(exactArithmetic('-')(8n, 3n), 5n);
  assert.equal(exactArithmetic('*')(4n, 5n), 20n);
  assert.equal(exactArithmetic('+')(9007199254740991, 2), 9007199254740993n);
});

test('returns no coefficient for unsupported, computed, and nested expressions', () => {
  const nestedColumns: readonly ScopeColumn[] = [
    {
      name: 'payload',
      type: 'struct',
      icebergFieldType: {
        type: 'struct',
        fields: [{ name: 'amount', type: 'decimal(8,2)' }],
      },
    },
  ];
  const nested = expression('payload.amount');
  assert.equal(rowCoefficient(nested, context(nestedColumns)), undefined);
  assert.equal(coefficient(nested, context(nestedColumns)), undefined);
  assert.equal(rowCoefficient(expression('abs(1)'), context([])), undefined);
  assert.equal(coefficient(expression('1 + 2'), context([])), undefined);
  assert.equal(
    rowCoefficient(expression('amount / 2'), context(decimalColumns)),
    undefined,
  );
  assert.equal(
    compileDecimalColumn(expression('amount'), context(decimalColumns)),
    undefined,
  );
  const unsupportedDecimalContext = context([
    { name: 'amount', type: 'decimal' },
  ]);
  assert.equal(
    rowCoefficient(expression('amount + abs(1.0)'), unsupportedDecimalContext),
    undefined,
  );
  assert.equal(
    coefficient(expression('amount + abs(1.0)'), unsupportedDecimalContext),
    undefined,
  );
  assert.equal(
    compileDecimalColumn(
      expression('amount + abs(1.0)'), unsupportedDecimalContext,
    ),
    undefined,
  );
  const maximumPrecisionContext = context([
    { name: 'amount', type: 'decimal', icebergType: 'decimal(38,2)' },
  ]);
  assert.equal(
    rowCoefficient(
      expression('amount + 1.00'), maximumPrecisionContext,
    ),
    undefined,
  );
  assert.equal(
    coefficient(expression('amount + 1.00'), maximumPrecisionContext),
    undefined,
  );

  const computedExpression = expression('amount');
  const computed = new Map<Expr, (row: SqlRow) => SqlValue>([
    [computedExpression, () => decimal('1.00')],
  ]);
  const computedContext: ExpressionContext = {
    ...context(decimalColumns),
    computed,
  };
  assert.equal(rowCoefficient(computedExpression, computedContext), undefined);
  assert.equal(coefficient(computedExpression, computedContext), undefined);

  const subqueryExpression = expression('amount');
  const subqueries = new Map<Expr, SubqueryExpression>([
    [subqueryExpression, {
      type: 'decimal',
      outerExpressions: [],
      compile: () => () => decimal('1.00'),
      async prepare() {
        return decimal('1.00');
      },
    }],
  ]);
  const subqueryContext: ExpressionContext = {
    ...context(decimalColumns),
    subqueries,
  };
  assert.equal(rowCoefficient(subqueryExpression, subqueryContext), undefined);
  assert.equal(coefficient(subqueryExpression, subqueryContext), undefined);

  const noCoefficient = coefficient(
    expression('amount'), context(decimalColumns),
  );
  assert(noCoefficient);
  assert.throws(() => noCoefficient.read([{ get: () => decimal('1.00') }], 0), {
    sqlCode: 'INTERNAL_ERROR', message: /Missing decimal coefficient reader/,
  });
  assert.throws(() => noCoefficient.bind?.([{ get: () => decimal('1.00') }]), {
    sqlCode: 'INTERNAL_ERROR', message: /Missing decimal coefficient reader/,
  });
});
