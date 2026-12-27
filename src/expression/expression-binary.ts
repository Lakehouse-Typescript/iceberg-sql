import { kernels } from './expression-kernels.ts';
import {
  invalidArgument, isInvalidValueError, SqlError,
} from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import { signed64Bits, signed64Limit } from '../values/constants.ts';
import { calendarInterval, isCalendarInterval } from '../values/interval.ts';
import { regexCall } from './spark-regex.ts';
import { likeEvaluator } from './expression-like.ts';
import type { Expr } from '../parser/ast.ts';
import type { SqlValue } from '../values/values.ts';
import {
  arithmetic,
  power10,
  signedInteger,
  checkComparable,
  comparisonCoercion,
  isInterval,
  prepareMembership,
  promoteValue,
} from '../values/values.ts';
import { asDecimal } from '../values/values-core.ts';
import { concatCall } from './scalar.ts';
import type { Evaluate } from './expression-columns.ts';
import type { Compile, DecimalTypeOf, TypeOf } from './expression-context.ts';
import { arithmeticCoercion } from '../values/values-arithmetic.ts';
import { requireBooleanType } from './expression-boolean-type.ts';

function membershipEvaluator<Input>(
  op: 'IN' | 'NOT IN',
  expression: Extract<Expr, { type: 'binary' }>,
  compile: Compile<Input>,
  typeOf: TypeOf,
  empty: Input,
  left: Evaluate<Input>,
): Evaluate<Input> {
  if (expression.right.type !== 'list') {
    throw new SqlError(
      'INTERNAL_ERROR',
      'Expected a preplanned IN subquery or a value list',
    );
  }
  const expressions = expression.right.expressions;
  const leftType = typeOf(expression.left);
  const types = expressions.map(typeOf);
  for (const type of types) {
    checkComparable(leftType, type);
  }
  const target = comparisonCoercion([leftType, ...types]);
  const negate = op === 'NOT IN';
  const values = expressions.map(compile);
  if (
    expressions.every((item) =>
      [
        'string',
        'integer',
        'numeric',
        'double',
        'boolean',
        'null',
        'interval',
      ].includes(item.type),
    )
  ) {
    try {
      const contains = prepareMembership(
        values.map((value) => value(empty)), negate,
        leftType !== 'unknown', target,
      );
      return (row) => contains(left(row));
    } catch (error) {
      if (!isInvalidValueError(error)) {
        throw error;
      }
    }
  }
  return kernels.membership(left, values, negate, target);
}

function arithmeticEvaluator<Input>(
  op: '+' | '-' | '*' | '/' | '%',
  expression: Extract<Expr, { type: 'binary' }>,
  typeOf: TypeOf,
  empty: Input,
  left: Evaluate<Input>,
  right: Evaluate<Input>,
  decimalTypeOf: DecimalTypeOf,
): Evaluate<Input> {
  const type = typeOf(expression);
  const coercion = arithmeticCoercion(
    typeOf(expression.left),
    typeOf(expression.right),
  );
  if (coercion) {
    return (row) =>
      arithmetic(
        op,
        promoteValue(left(row), coercion),
        promoteValue(right(row), coercion),
        type,
      );
  }
  const decimalType =
    type === 'decimal'
      ? decimalTypeOf(expression)
      : undefined;
  const literal = (item: Expr) =>
    item.type === 'integer' || item.type === 'numeric';
  const literalLeft = literal(expression.left);
  if (type === 'bigint' && op === '%' && expression.right.type === 'integer') {
    const constant = right(empty);
    if (typeof constant === 'bigint' ||
        (typeof constant === 'number' && Number.isSafeInteger(constant))) {
      const divisor = BigInt(constant);
      if (divisor !== 0n && divisor >= -signed64Limit &&
        divisor < signed64Limit) {
        return (row) => {
          const value = left(row);
          return typeof value === 'bigint'
            ? value % divisor
            : arithmetic(op, value, constant, type);
        };
      }
    }
  }
  if (
    type === 'decimal' &&
    (op === '+' || op === '-') &&
    ((literalLeft && expression.right.type === 'ref') ||
      (literal(expression.right) && expression.left.type === 'ref'))
  ) {
    const read = literalLeft ? right : left;
    const constant = (literalLeft ? left : right)(empty);
    const compute = (value: SqlValue) =>
      literalLeft
        ? arithmetic(op, constant, value, type, decimalType)
        : arithmetic(op, value, constant, type, decimalType);
    return kernels.decimalConstant(read, compute);
  }
  return (row) => arithmetic(op, left(row), right(row), type, decimalType);
}

function comparisonEvaluator<Input>(
  op: '=' | '!=' | '<' | '<=' | '>' | '>=',
  expression: Extract<Expr, { type: 'binary' }>,
  typeOf: TypeOf,
  left: Evaluate<Input>,
  right: Evaluate<Input>,
): Evaluate<Input> {
  const leftType = typeOf(expression.left);
  const rightType = typeOf(expression.right);
  checkComparable(leftType, rightType);
  const target = comparisonCoercion([leftType, rightType]);
  return kernels.comparison(
    op, left, right, target,
    leftType === 'date' && rightType === 'date' && !target,
  );
}

export function bindBinary<Input>(
  expression: Extract<Expr, { type: 'binary' }>,
  compile: Compile<Input>,
  typeOf: TypeOf,
  empty: Input,
  decimalTypeOf: DecimalTypeOf,
  isFloat: (expression: Expr) => boolean,
  maxStringLength?: number,
): Evaluate<Input> {
  const left = compile(expression.left);
  const { op } = expression;
  const special = specialBinaryEvaluator(
    op, expression, compile, typeOf, empty, isFloat, maxStringLength, left,
  );
  if (special) {
    return special;
  }
  const right = compile(expression.right);
  switch (op) {
    case 'AND':
    case 'OR':
      requireBooleanType(typeOf(expression.left), true);
      requireBooleanType(typeOf(expression.right), true);
      return kernels.logical(op, left, right);
    case '||': {
      const { evaluate } = concatCall([
        typeOf(expression.left),
        typeOf(expression.right),
      ], maxStringLength, [
        isFloat(expression.left),
        isFloat(expression.right),
      ]);
      return (row) => evaluate([left(row), right(row)]);
    }
    case 'IS DISTINCT FROM':
    case 'IS NOT DISTINCT FROM': {
      const leftType = typeOf(expression.left);
      const rightType = typeOf(expression.right);
      checkComparable(leftType, rightType);
      const target = comparisonCoercion([leftType, rightType]);
      return kernels.comparison(op, left, right, target);
    }
    case '+':
    case '-':
    case '*':
    case '/':
    case '%':
      return arithmeticEvaluator(
        op,
        expression,
        typeOf,
        empty,
        left,
        right,
        decimalTypeOf,
      );
    case '=':
    case '!=':
    case '<':
    case '<=':
    case '>':
    case '>=':
      return comparisonEvaluator(op, expression, typeOf, left, right);
    case 'LIKE':
    case 'NOT LIKE':
    case 'ILIKE':
    case 'NOT ILIKE': {
      let escape: Evaluate<Input> | undefined;
      if (expression.escape) {
        const escapeType = typeOf(expression.escape);
        if (escapeType !== 'string' && escapeType !== 'unknown') {
          throw invalidArgument('LIKE ESCAPE expects a string expression');
        }
        escape = compile(expression.escape);
      }
      return likeEvaluator(op, expression, left, right, escape);
    }
  }
  throw new SqlError(
    'UNSUPPORTED_FEATURE',
    `Unsupported binary operator: ${op}`,
  );
}

function specialBinaryEvaluator<Input>(
  op: Extract<Expr, { type: 'binary' }>['op'],
  expression: Extract<Expr, { type: 'binary' }>,
  compile: Compile<Input>,
  typeOf: TypeOf,
  empty: Input,
  isFloat: (expression: Expr) => boolean,
  maxStringLength: number | undefined,
  left: Evaluate<Input>,
): Evaluate<Input> | undefined {
  if (op === 'IN' || op === 'NOT IN') {
    return membershipEvaluator(
      op, expression, compile, typeOf, empty, left,
    );
  }
  if (op === 'DIV') {
    return divisionEvaluator(left, compile(expression.right));
  }
  if (op === 'RLIKE') {
    return regexEvaluator(
      expression,
      typeOf,
      isFloat,
      maxStringLength,
      left,
      compile(expression.right),
    );
  }
}

function divisionEvaluator<Input>(
  left: Evaluate<Input>,
  right: Evaluate<Input>,
): Evaluate<Input> {
  return (row) => {
    const dividend = left(row);
    const divisor = right(row);
    if (dividend === null || divisor === null) {
      return null;
    }
    if (isInterval(dividend) || isInterval(divisor)) {
      if (
        !isInterval(dividend) ||
        !isInterval(divisor) ||
        isCalendarInterval(dividend) || isCalendarInterval(divisor) ||
        calendarInterval(dividend.type) !== calendarInterval(divisor.type)
      ) {
        throw invalidArgument('DIV requires compatible interval arguments');
      }
      if (divisor.value === 0n) {
        throw new SqlError('DIVISION_BY_ZERO', 'Division by zero');
      }
      return signedInteger(dividend.value / divisor.value, signed64Bits);
    }
    const numerator = asDecimal(dividend);
    const denominator = asDecimal(divisor);
    if (denominator.coefficient === 0n) {
      throw new SqlError('DIVISION_BY_ZERO', 'Division by zero');
    }
    const quotient = numerator.coefficient * power10(denominator.scale) /
      (denominator.coefficient * power10(numerator.scale));
    return signedInteger(quotient, signed64Bits);
  };
}

function regexEvaluator<Input>(
  expression: Extract<Expr, { type: 'binary' }>,
  typeOf: TypeOf,
  isFloat: (expression: Expr) => boolean,
  maxStringLength: number | undefined,
  left: Evaluate<Input>,
  right: Evaluate<Input>,
): Evaluate<Input> {
  const call = regexCall(
    'rlike',
    [typeOf(expression.left), typeOf(expression.right)],
    maxStringLength,
    [isFloat(expression.left), isFloat(expression.right)],
  );
  const evaluator = requireValue(call, 'Missing RLIKE evaluator');
  return (row) => evaluator.evaluate([left(row), right(row)]);
}
