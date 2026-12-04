import {
  getSqlErrorCode, invalidArgument, SqlError,
} from '../shared/errors.ts';
import {
  checkStringLength,
  defaultMaxStringLength,
} from '../runtime/limits.ts';
import type { Expr } from '../parser/ast.ts';
import type { ColumnVector } from '../table-source/source.ts';
import { signed64Bits } from '../values/constants.ts';
import type { SqlRow, SqlValue } from '../values/values.ts';
import {
  date, equal, exactInteger, isList, isMap, signedInteger,
} from '../values/values.ts';
import { interval, isIntervalType } from '../values/interval.ts';
import type {
  Evaluate,
  ColumnAccess,
} from './expression-columns.ts';
import {
  columnAccess,
  findColumnAccess,
  readColumn,
  readFields,
} from './expression-columns.ts';
import {
  expressionFieldType, expressionType,
} from './expression-types.ts';
import { requireBooleanType } from './expression-boolean-type.ts';
import { inferDecimalType } from './expression-decimal-types.ts';
import { isConstant } from './expression-tree.ts';
import type {
  Compile, DecimalTypeOf, ExpressionContext, TypeOf,
} from './expression-context.ts';
import { parameter } from './expression-context.ts';
import { decimalLiteral, integralLiteral } from '../values/decimal-type.ts';
import type { DecimalType } from '../values/decimal-type.ts';
import {
  bindTryCast, cast, sparkFloatString, validateCastTarget,
} from './expression-cast.ts';
import { bindBinary } from './expression-binary.ts';
import {
  bindUnary,
  bindTernary,
  bindCase,
  bindExtract,
  bindSubstring,
  bindCall,
} from './expression-operations.ts';

const decimalInferenceCaches =
  new WeakMap<ExpressionContext, WeakMap<Expr, DecimalType | null>>();

export type { ScopeColumn, Evaluate } from './expression-columns.ts';
export {
  matchesQualifier,
  findColumnIndex,
  columnIndex,
  referencePath,
  findColumnAccess,
  columnAccess,
  readColumn,
} from './expression-columns.ts';
export {
  expressionKey,
  expressionFieldType,
  expressionType,
} from './expression-types.ts';
export {
  conjunction, expressionChildren, isAggregate, isConstant,
  selectExpressions, windowExpressions,
} from './expression-tree.ts';
export type {
  Compile, ExpressionContext, SubqueryExpression, TypeOf,
} from './expression-context.ts';
export { parameter } from './expression-context.ts';

export function decimalExpressionType(
  expression: Expr,
  context: ExpressionContext,
) {
  let cache = decimalInferenceCaches.get(context);
  if (!cache) {
    cache = new WeakMap();
    decimalInferenceCaches.set(context, cache);
  }
  if (cache.has(expression)) {
    return cache.get(expression) ?? undefined;
  }
  const type = inferDecimalType(expression, context, (constant) =>
    compileExpression(constant, context)([]),
  );
  cache.set(expression, type ?? null);
  return type;
}

interface ExpressionBindings<Input> {
  readonly empty: Input;
  read(access: ColumnAccess): Evaluate<Input>;
  override?(expression: Expr): Evaluate<Input> | undefined;
}

const rowBindings: ExpressionBindings<SqlRow> = {
  empty: [],
  read: readColumn,
};

export interface ColumnCursor {
  readonly vectors: readonly ColumnVector[];
  index: number;
}

const columnBindings: ExpressionBindings<ColumnCursor> = {
  empty: { vectors: [], index: 0 },
  read({ index, path }) {
    if (!path.length) {
      return (cursor) => cursor.vectors[index]?.get(cursor.index) ?? null;
    }
    return (cursor) =>
      readFields(cursor.vectors[index]?.get(cursor.index) ?? null, path);
  },
};

export function compileExpression(
  expression: Expr,
  context: ExpressionContext,
): Evaluate {
  const { computed, subqueries } = context;
  const bindings =
    computed?.size || subqueries?.size
      ? {
          ...rowBindings,
          override: (expr: Expr) =>
            computed?.get(expr) ?? subqueries?.get(expr)?.compile(context),
        }
      : rowBindings;
  return bindExpression(expression, context, bindings);
}

export function compilePredicate(
  expression: Expr,
  context: ExpressionContext,
): Evaluate {
  requireBooleanType(expressionType(expression, context));
  return compileExpression(expression, context);
}

export function compileColumnExpression(
  expression: Expr,
  {
    columns,
    parameters,
    maxStringLength,
  }: Pick<ExpressionContext, 'columns' | 'parameters' | 'maxStringLength'>,
): Evaluate<ColumnCursor> {
  return bindExpression(
    expression,
    { columns, parameters, maxStringLength },
    columnBindings,
  );
}

function bindExpression<Input>(
  expression: Expr,
  context: ExpressionContext,
  bindings: ExpressionBindings<Input>,
): Evaluate<Input> {
  const evaluate = bindExpressionValue(expression, context, bindings);
  const maximum = context.maxStringLength ?? defaultMaxStringLength;
  let operator: string;
  if (expression.type === 'call') {
    operator = expression.function.name;
  } else if (expression.type === 'binary' && expression.op === '||') {
    operator = 'concat';
  } else {
    operator = expression.type;
  }
  return (row) => {
    const value = evaluate(row);
    if (typeof value === 'string') {
      checkStringLength(value.length, maximum, operator);
    }
    return value;
  };
}

function bindExpressionValue<Input>(
  expression: Expr,
  context: ExpressionContext,
  bindings: ExpressionBindings<Input>,
): Evaluate<Input> {
  const override = bindings.override?.(expression);
  if (override) {
    return override;
  }
  const compile = (expr: Expr) => bindExpression(expr, context, bindings);
  const typeOf = (expr: Expr) => expressionType(expr, context);
  const decimalTypeOf: DecimalTypeOf = (expr) =>
    decimalExpressionType(expr, context);
  switch (expression.type) {
    case 'null':
      return () => null;
    case 'interval': {
      const value = interval(
        BigInt(expression.value),
        expression.intervalType,
      );
      return () => value;
    }
    case 'integer':
    case 'double': {
      const value = numericValue(expression);
      return () => value;
    }
    case 'string':
    case 'boolean':
      return () => expression.value;
    case 'numeric': {
      const value = decimalLiteral(expression.value);
      return () => value;
    }
    case 'ref':
      if (
        expression.dateFallback &&
        !findColumnAccess(context.columns, expression)
      ) {
        const value = date(expression.dateFallback);
        return () => value;
      }
      return bindings.read(columnAccess(context.columns, expression));
    case 'subscript':
      return bindSubscript(expression, compile, typeOf);
    case 'field': {
      typeOf(expression);
      const read = compile(expression.value);
      return (row) => readFields(read(row), [expression.name]);
    }
    case 'parameter': {
      const value = parameter(expression.name, context.parameters);
      return () => value;
    }
    case 'cast':
      return bindCast(expression, compile, typeOf, bindings.empty, context);
    case 'unary':
      return bindUnary(expression, compile, typeOf, decimalTypeOf);
    case 'binary': {
      const evaluate = bindBinary(
        expression,
        compile,
        typeOf,
        bindings.empty,
        decimalTypeOf,
        (operand) => expressionFieldType(operand, context) === 'float',
        context.maxStringLength,
      );
      if (expressionFieldType(expression, context) === 'float') {
        return (row) => {
          const value = evaluate(row);
          return typeof value === 'number' ? Math.fround(value) : value;
        };
      }
      return evaluate;
    }
    case 'ternary':
      return bindTernary(expression, compile, typeOf);
    case 'case':
      return bindCase(expression, compile, typeOf, decimalTypeOf);
    case 'extract':
      return bindExtract(expression, compile);
    case 'substring':
      return bindSubstring(
        expression,
        compile,
        typeOf,
        (operand) => expressionFieldType(operand, context) === 'float',
      );
    case 'call':
      return bindCall(expression, compile, typeOf, bindings.empty, {
        decimalTypeOf,
        maxStringLength: context.maxStringLength,
        isConstant: (argument) => isConstant(argument, context),
        fieldTypeOf: (argument) => {
          if (typeOf(argument) === 'decimal') {
            const type = decimalTypeOf(argument);
            if (type) {
              return `decimal(${type.precision},${type.scale})`;
            }
          }
          return expressionFieldType(argument, context);
        },
        isFloat: (argument) =>
          expressionFieldType(argument, context) === 'float',
      });
    default:
      throw new SqlError(
        'UNSUPPORTED_FEATURE',
        `Unsupported SQL expression: ${expression.type}`,
      );
  }
}

function numericValue(
  expression: Extract<Expr, { type: 'integer' | 'double' }>,
) {
  const { value: text } = expression;
  if (expression.type === 'integer') {
    return expression.bigint
      ? signedInteger(BigInt(text), signed64Bits)
      : integralLiteral(text);
  }
  const number = Number(text);
  const value = expression.float ? Math.fround(number) : number;
  if (!Number.isFinite(value)) {
    const type = expression.float ? 'Float' : 'Double';
    throw new SqlError(
      'NUMERIC_OUT_OF_RANGE',
      `${type} literal is out of range: ${text}`,
    );
  }
  return value;
}

function bindSubscript<Input>(
  expression: Extract<Expr, { type: 'subscript' }>,
  compile: Compile<Input>,
  typeOf: TypeOf,
): Evaluate<Input> {
  typeOf(expression);
  const read = compile(expression.value);
  const readIndex = compile(expression.index);
  return (row) => {
    const value = read(row);
    if (value === null) {
      return null;
    }
    const index = readIndex(row);
    if (index === null) {
      return null;
    }
    if (isList(value)) {
      if (typeof index !== 'number' && typeof index !== 'bigint') {
        throw invalidArgument('Array subscripts require an integer index');
      }
      const position = exactInteger(index);
      const length = value.elements.length;
      if (position < 0n || position >= length) {
        throw new SqlError(
          'INVALID_ARRAY_INDEX',
          `Array index ${position} is out of bounds for length ${length}`,
        );
      }
      return value.elements[Number(position)] ?? null;
    }
    if (isMap(value)) {
      return value.entries.find(([key]) => equal(key, index) === true)?.[1] ??
        null;
    }
    throw invalidArgument('Subscripts require a list or map');
  };
}

function bindCast<Input>(
  expression: Extract<Expr, { type: 'cast' }>,
  compile: Compile<Input>,
  typeOf: TypeOf,
  empty: Input,
  context: ExpressionContext,
): Evaluate<Input> {
  validateCastTarget(expression.to.name);
  const operand = compile(expression.operand);
  const type = expression.to;
  const tolerant = expression.onError === 'null';
  const stringify = ['string', 'text', 'varchar'].includes(type.name);
  const floatInput = stringify &&
    expressionFieldType(expression.operand, context) === 'float';
  const stringType = stringify
    ? expressionFieldType(expression.operand, context)
    : undefined;
  const input = tolerant || isIntervalType(type.name) || stringify
    ? typeOf(expression.operand)
    : 'unknown';
  const convert = tolerant
    ? bindTryCast(type, input, stringType)
    : (value: SqlValue) => cast(type, value, input, stringType);
  const convertValue = (value: SqlValue) =>
    floatInput && typeof value === 'number'
      ? sparkFloatString(value)
      : convert(value);
  if (expression.operand.type === 'string') {
    try {
      const value = convertValue(operand(empty));
      return () => value;
    } catch (error) {
      const code = getSqlErrorCode(error);
      if (code !== 'INVALID_ARGUMENT' && code !== 'NUMERIC_OUT_OF_RANGE') {
        throw error;
      }
      return () => { throw error; };
    }
  }
  return (row) => convertValue(operand(row));
}
