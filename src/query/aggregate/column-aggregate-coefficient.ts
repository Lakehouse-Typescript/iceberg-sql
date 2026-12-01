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
import type { SqlRow } from '../../values/values.ts';
import {
  decimal,
  decimalAtScale,
  exactInteger,
  isDecimal,
  power10,
} from '../../values/values.ts';
import { asDecimal } from '../../values/values-core.ts';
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

export interface RowCoefficient {
  readonly scale: number;
  read(row: SqlRow): ExactCoefficient | null;
}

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

function scaledRowReader(
  value: RowCoefficient,
  scale: number,
): RowCoefficient['read'] {
  if (value.scale === scale) {
    return value.read;
  }
  const factor = compact(power10(scale - value.scale));
  const multiply = exactArithmetic('*');
  return (row) => {
    const coefficient = value.read(row);
    return coefficient === null ? null : multiply(coefficient, factor);
  };
}

export function rowCoefficient(
  expr: Expr,
  context: ExpressionContext,
): RowCoefficient | undefined {
  if (context.computed?.has(expr) || context.subqueries?.has(expr)) {
    return;
  }
  if (expr.type === 'numeric') {
    const value = decimal(expr.value);
    const coefficient = compact(value.coefficient);
    return { scale: value.scale, read: () => coefficient };
  }
  if (expr.type === 'integer') {
    const coefficient = compact(BigInt(expr.value));
    return { scale: 0, read: () => coefficient };
  }
  if (expr.type === 'ref') {
    return rowReferenceCoefficient(expr, context);
  }
  if (expr.type !== 'binary') {
    return;
  }
  return rowBinaryCoefficient(expr, context);
}

function rowReferenceCoefficient(
  expr: Extract<Expr, { type: 'ref' }>,
  context: ExpressionContext,
): RowCoefficient | undefined {
  const { column, index, path } = columnAccess(context.columns, expr);
  if (path.length) {
    return;
  }
  if (column.type === 'decimal') {
    const type = decimalExpressionType(expr, context);
    if (!type) {
      return;
    }
    return {
      scale: type.scale,
      read(row) {
        const value = row[index] ?? null;
        if (value === null) {
          return null;
        }
        if (isDecimal(value) && value.scale === type.scale) {
          return compact(value.coefficient);
        }
        return compact(
          decimalAtScale(
            asDecimal(value), type.precision, type.scale, true,
          ).coefficient,
        );
      },
    };
  }
  if (column.type === 'integer' || column.type === 'bigint') {
    return {
      scale: 0,
      read(row) {
        const value = row[index] ?? null;
        if (value === null) {
          return null;
        }
        if (typeof value === 'number' && Number.isSafeInteger(value)) {
          return value;
        }
        return compact(
          typeof value === 'bigint' ? value : exactInteger(value),
        );
      },
    };
  }
}

function rowBinaryCoefficient(
  expr: Extract<Expr, { type: 'binary' }>,
  context: ExpressionContext,
): RowCoefficient | undefined {
  if (
    (expr.op !== '+' && expr.op !== '-' && expr.op !== '*') ||
    expressionType(expr, context) !== 'decimal'
  ) {
    return;
  }
  const left = rowCoefficient(expr.left, context);
  const right = rowCoefficient(expr.right, context);
  const type = decimalExpressionType(expr, context);
  if (!left || !right || !type || type.precision === maximumDecimalPrecision) {
    return;
  }
  const scale = expr.op === '*'
    ? left.scale + right.scale
    : Math.max(left.scale, right.scale);
  if (type.scale !== scale) {
    return;
  }
  const readLeft = scaledRowReader(
    left,
    expr.op === '*' ? left.scale : scale,
  );
  const readRight = scaledRowReader(
    right,
    expr.op === '*' ? right.scale : scale,
  );
  const combine = exactArithmetic(expr.op);
  const limit = power10(type.precision);
  return {
    scale,
    read(row) {
      const a = readLeft(row);
      const b = readRight(row);
      if (a === null || b === null) {
        return null;
      }
      const value = combine(a, b);
      if (
        (typeof value === 'bigint' &&
          (value >= limit || value <= -limit)) ||
        (typeof value === 'number' && type.precision < 16 &&
          (value >= Number(limit) || value <= -Number(limit)))
      ) {
        throw new SqlError(
          'NUMERIC_OUT_OF_RANGE',
          'Decimal exceeds target precision',
        );
      }
      return value;
    },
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
