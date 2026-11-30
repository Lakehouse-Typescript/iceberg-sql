import { SqlError } from '../../shared/errors.ts';
import {
  maximumCompactDecimalPrecision, maximumDecimalPrecision,
} from '../../values/constants.ts';
import {
  columnAccess, decimalExpressionType, expressionType,
} from '../../expression/expression.ts';
import type {
  ColumnCursor,
  Evaluate,
  ExpressionContext,
} from '../../expression/expression.ts';
import type { ColumnVector } from '../../table-source/source.ts';
import type { Expr } from '../../parser/ast.ts';
import { decimal, power10 } from '../../values/values.ts';
import { requireValue } from '../../shared/require-value.ts';

export interface Coefficient {
  readonly scale: number;
  readonly literal?: ExactCoefficient;
  read(
    vectors: readonly ColumnVector[],
    index: number,
  ): ExactCoefficient | null;
}

export type ExactCoefficient = number | bigint;

export function compact(value: bigint): ExactCoefficient {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value;
}

const operations = {
  '+': {
    numbers: (a: number, b: number) => a + b,
    integers: (a: bigint, b: bigint) => a + b,
  },
  '-': {
    numbers: (a: number, b: number) => a - b,
    integers: (a: bigint, b: bigint) => a - b,
  },
  '*': {
    numbers: (a: number, b: number) => a * b,
    integers: (a: bigint, b: bigint) => a * b,
  },
};

export function exactArithmetic(op: '+' | '-' | '*') {
  const { numbers, integers } = operations[op];
  return (a: ExactCoefficient, b: ExactCoefficient): ExactCoefficient => {
    if (typeof a === 'number' && typeof b === 'number') {
      const value = numbers(a, b);
      if (Number.isSafeInteger(value)) {
        return value;
      }
    }
    return integers(BigInt(a), BigInt(b));
  };
}

export function coefficient(
  expr: Expr,
  context: ExpressionContext,
): Coefficient | undefined {
  if (context.computed?.has(expr) || context.subqueries?.has(expr)) {
    return;
  }
  if (expr.type === 'numeric' || expr.type === 'integer') {
    const value = decimal(expr.value);
    const literal = compact(value.coefficient);
    return { scale: value.scale, literal, read: () => literal };
  }
  if (expr.type === 'ref') {
    const { column, index, path } = columnAccess(context.columns, expr);
    const match = /^decimal\(\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(
      column.icebergType ?? '',
    );
    if (path.length || !match) {
      return;
    }
    const read = (vectors: readonly ColumnVector[], row: number) => {
      const vector = requireValue(vectors[index], 'Missing decimal vector');
      if (!vector.decimalCoefficient) {
        throw new SqlError(
          'INTERNAL_ERROR',
          'Missing decimal coefficient reader',
        );
      }
      return vector.decimalCoefficient(row);
    };
    if (Number(match[1]) > maximumCompactDecimalPrecision) {
      return { scale: Number(match[2]), read };
    }
    return {
      scale: Number(match[2]),
      read(vectors, row) {
        const value = read(vectors, row);
        return value === null ? null : compact(value);
      },
    };
  }
  if (
    expr.type !== 'binary' ||
    (expr.op !== '+' && expr.op !== '-' && expr.op !== '*') ||
    expressionType(expr, context) !== 'decimal'
  ) {
    return;
  }
  const left = coefficient(expr.left, context),
    right = coefficient(expr.right, context);
  if (!left || !right) {
    return;
  }
  const scale =
    expr.op === '*'
      ? left.scale + right.scale
      : Math.max(left.scale, right.scale);
  const result = decimalExpressionType(expr, context);
  if (
    !result ||
    result.scale !== scale ||
    result.precision === maximumDecimalPrecision
  ) {
    return;
  }
  const leftRead = scaledReader(left, expr.op === '*' ? left.scale : scale);
  const rightRead = scaledReader(right, expr.op === '*' ? right.scale : scale);
  const combine = exactArithmetic(expr.op);
  return {
    scale,
    read(vectors, index) {
      const a = leftRead(vectors, index), b = rightRead(vectors, index);
      return a === null || b === null ? null : combine(a, b);
    },
  };
}

export function compileDecimalColumn(
  expr: Expr,
  context: ExpressionContext,
): Evaluate<ColumnCursor> | undefined {
  if (expr.type !== 'binary' || expressionType(expr, context) !== 'decimal') {
    return;
  }
  const compiled = coefficient(expr, context);
  if (!compiled) {
    return;
  }
  return ({ vectors, index }) => {
    const value = compiled.read(vectors, index);
    return value === null ? null : decimal(BigInt(value), compiled.scale);
  };
}

function scaledReader(
  value: Coefficient,
  scale: number,
): Coefficient['read'] {
  if (value.scale === scale) {
    return value.read;
  }
  const factor = compact(power10(scale - value.scale));
  const multiply = exactArithmetic('*');
  if (value.literal !== undefined) {
    const scaled = multiply(value.literal, factor);
    return () => scaled;
  }
  return (vectors, index) => {
    const next = value.read(vectors, index);
    return next === null ? null : multiply(next, factor);
  };
}
