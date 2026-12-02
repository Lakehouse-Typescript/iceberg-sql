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
  bind?(vectors: readonly ColumnVector[]): BoundCoefficientReader;
  read(
    vectors: readonly ColumnVector[],
    index: number,
  ): ExactCoefficient | null;
}

export type ExactCoefficient = number | bigint;
export type BoundCoefficientReader = (index: number) => ExactCoefficient | null;

const referenceCoefficients = new WeakMap<
  ExpressionContext,
  Map<number, Coefficient>
>();

interface BoundReference {
  readonly read: BoundCoefficientReader;
  bindings: number;
  row: number;
  value: ExactCoefficient | null;
}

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

function literalCoefficient(
  expr:
    | Extract<Expr, { type: 'integer' }>
    | Extract<Expr, { type: 'numeric' | 'string' }>,
): Coefficient {
  const value = decimal(expr.value);
  const literal = compact(value.coefficient);
  return {
    scale: value.scale,
    literal,
    bind: () => () => literal,
    read: () => literal,
  };
}

function referenceCoefficient(
  expr: Extract<Expr, { type: 'ref' }>,
  context: ExpressionContext,
): Coefficient | undefined {
  const { column, index, path } = columnAccess(context.columns, expr);
  const match = /^decimal\(\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(
    column.icebergType ?? '',
  );
  if (path.length || !match) {
    return;
  }
  let references = referenceCoefficients.get(context);
  const cached = references?.get(index);
  if (cached) {
    return cached;
  }
  if (!references) {
    references = new Map();
    referenceCoefficients.set(context, references);
  }
  const scale = Number(match[2]);
  const reference = makeReferenceCoefficient(
    index,
    scale,
    Number(match[1]) <= maximumCompactDecimalPrecision,
  );
  references.set(index, reference);
  return reference;
}

function makeReferenceCoefficient(
  index: number,
  scale: number,
  compactValues: boolean,
): Coefficient {
  const read = (vectors: readonly ColumnVector[], row: number) => {
    const vector = requireValue(vectors[index], 'Missing decimal vector');
    if (!vector.decimalCoefficient) {
      throw new SqlError(
        'INTERNAL_ERROR', 'Missing decimal coefficient reader',
      );
    }
    return vector.decimalCoefficient(row);
  };
  const boundReferences = new WeakMap<
    readonly ColumnVector[],
    BoundReference
  >();
  return {
    scale,
    read(vectors, row) {
      const value = read(vectors, row);
      return !compactValues || value === null ? value : compact(value);
    },
    bind(vectors) {
      const vector = requireValue(vectors[index], 'Missing decimal vector');
      const readCoefficient = vector.decimalCoefficient;
      if (!readCoefficient) {
        throw new SqlError(
          'INTERNAL_ERROR', 'Missing decimal coefficient reader',
        );
      }
      const existing = compactValues ? boundReferences.get(vectors) : undefined;
      if (existing) {
        existing.bindings++;
        return existing.read;
      }
      const readBoundCoefficient = readCoefficient.bind(vector);
      if (!compactValues) {
        return readBoundCoefficient;
      }
      const bound: BoundReference = {
        bindings: 1,
        row: -1,
        value: null,
        read: (row) => {
          if (bound.bindings > 1 && row === bound.row) {
            return bound.value;
          }
          const value = readBoundCoefficient(row);
          const result = value === null ? null : compact(value);
          if (bound.bindings > 1) {
            bound.row = row;
            bound.value = result;
          }
          return result;
        },
      };
      boundReferences.set(vectors, bound);
      return bound.read;
    },
  };
}

function binaryCoefficient(
  expr: Extract<Expr, { type: 'binary' }>,
  context: ExpressionContext,
): Coefficient | undefined {
  if (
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
    bind(vectors) {
      const readLeft = scaledBoundReader(
        left,
        expr.op === '*' ? left.scale : scale,
        vectors,
      );
      const readRight = scaledBoundReader(
        right,
        expr.op === '*' ? right.scale : scale,
        vectors,
      );
      return (index) => {
        const a = readLeft(index), b = readRight(index);
        return a === null || b === null ? null : combine(a, b);
      };
    },
    read(vectors, index) {
      const a = leftRead(vectors, index), b = rightRead(vectors, index);
      return a === null || b === null ? null : combine(a, b);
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
    return literalCoefficient(expr);
  }
  if (expr.type === 'ref') {
    return referenceCoefficient(expr, context);
  }
  return expr.type === 'binary' ? binaryCoefficient(expr, context) : undefined;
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

function scaledBoundReader(
  value: Coefficient,
  scale: number,
  vectors: readonly ColumnVector[],
): BoundCoefficientReader {
  const read = value.bind?.(vectors) ??
    ((index: number) => value.read(vectors, index));
  if (value.scale === scale) {
    return read;
  }
  const factor = compact(power10(scale - value.scale));
  const multiply = exactArithmetic('*');
  if (value.literal !== undefined) {
    const scaled = multiply(value.literal, factor);
    return () => scaled;
  }
  return (index) => {
    const next = read(index);
    return next === null ? null : multiply(next, factor);
  };
}
