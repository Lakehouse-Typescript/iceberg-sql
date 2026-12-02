import {
  getSqlErrorCode, invalidArgument, SqlError,
} from '../shared/errors.ts';
import { compileRegex } from './regex-engine.ts';
import type { CompiledRegex } from './regex-engine.ts';
import type { Expr } from '../parser/ast.ts';
import type { SqlValue } from '../values/values.ts';
import {
  arithmetic,
  checkComparable,
  compare,
  comparisonCoercion,
  equal,
  isDecimal,
  isDate,
  prepareMembership,
  promoteValue,
  truth,
} from '../values/values.ts';
import { concatCall } from './scalar.ts';
import type { Evaluate } from './expression-columns.ts';
import type { Compile, DecimalTypeOf, TypeOf } from './expression-context.ts';
import { arithmeticCoercion } from '../values/values-arithmetic.ts';
import { requireBooleanType } from './expression-types.ts';

const decimalResultCacheCapacity = 64;
const decimalResultCacheHitLimit = 64;

function logical<Input>(
  op: 'AND' | 'OR',
  left: Evaluate<Input>,
  right: Evaluate<Input>,
): Evaluate<Input> {
  return (row) => {
    const first = truth(promoteValue(left(row), 'boolean'));
    if (
      (op === 'AND' && first === false) ||
      (op === 'OR' && first === true)
    ) {
      return first;
    }
    const second = truth(promoteValue(right(row), 'boolean'));
    if (
      (op === 'AND' && second === false) ||
      (op === 'OR' && second === true)
    ) {
      return second;
    }
    return first === null || second === null ? null : second;
  };
}

function likePattern(
  pattern: string,
  escape: string,
  ignoreCase: boolean,
): CompiledRegex {
  const tokens: string[] = [];
  for (let index = 0; index < pattern.length; index++) {
    let char = pattern.charAt(index);
    if (char === escape) {
      char = pattern.charAt(++index);
      if (char !== escape && char !== '%' && char !== '_') {
        throw invalidArgument('Invalid escape sequence in LIKE pattern');
      }
    } else if (char === '%' || char === '_') {
      tokens.push(char === '%' ? '.*' : '.');
      continue;
    }
    tokens.push(char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  }
  try {
    return compileRegex(`\\A(?:${tokens.join('')})\\z`, {
      ignoreCase,
      unicodeCase: ignoreCase,
      multiline: false,
      dotAll: true,
    });
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    throw invalidArgument(`Invalid LIKE pattern: ${error.message}`);
  }
}

function constantLike(
  pattern: string,
  escape: string,
  ignoreCase: boolean,
): (value: string) => boolean {
  if (
    ignoreCase ||
    pattern.includes(escape) ||
    pattern.includes('_') ||
    /[\uD800-\uDFFF]/.test(pattern)
  ) {
    const regex = likePattern(pattern, escape, ignoreCase);
    return (value) => regex.test(value);
  }
  if (!pattern.includes('%')) {
    return (value) => value === pattern;
  }
  const segments = pattern.split('%');
  const prefix = segments.shift() ?? '';
  const suffix = segments.pop() ?? '';
  const middle = segments.filter(Boolean);
  return (value) => {
    const end = value.length - suffix.length;
    if (
      end < prefix.length ||
      !value.startsWith(prefix) ||
      !value.endsWith(suffix)
    ) {
      return false;
    }
    let offset = prefix.length;
    for (const segment of middle) {
      const index = value.indexOf(segment, offset);
      if (index < 0 || index + segment.length > end) {
        return false;
      }
      offset = index + segment.length;
    }
    return true;
  };
}

function membership<Input>(
  needle: SqlValue,
  values: readonly Evaluate<Input>[],
  row: Input,
  negate: boolean,
): SqlValue {
  if (values.length === 0) {
    return negate;
  }
  if (needle === null) {
    return null;
  }
  let maybe = false;
  for (const value of values) {
    const match = equal(needle, value(row));
    if (match === true) {
      return !negate;
    }
    if (match === null) {
      maybe = true;
    }
  }
  return maybe ? null : negate;
}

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
  const convert = (value: SqlValue) =>
    target === undefined ? value : promoteValue(value, target);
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
      const code = getSqlErrorCode(error);
      if (code !== 'INVALID_ARGUMENT' && code !== 'NUMERIC_OUT_OF_RANGE') {
        throw error;
      }
    }
  }
  const candidates = values.map((value) => (row: Input) => convert(value(row)));
  return (row) => membership(convert(left(row)), candidates, row, negate);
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
    let scale: number | undefined;
    let cache: Map<bigint, SqlValue> | undefined = new Map();
    let hits = 0;
    return (row) => {
      const value = read(row);
      if (!cache || !isDecimal(value)) {
        return compute(value);
      }
      scale ??= value.scale;
      if (scale !== value.scale) {
        return compute(value);
      }
      const cached = cache.get(value.coefficient);
      if (cached !== undefined) {
        hits++;
        return cached;
      }
      const result = compute(value);
      if (cache.size < decimalResultCacheCapacity) {
        cache.set(value.coefficient, result);
      } else if (hits < decimalResultCacheHitLimit) {
        cache = undefined;
      }
      return result;
    };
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
  if (leftType === 'date' && rightType === 'date' && !target) {
    return (row) => {
      const leftValue = left(row);
      const rightValue = right(row);
      if (leftValue === null || rightValue === null) {
        return null;
      }
      if (isDate(leftValue) && isDate(rightValue)) {
        const leftDay = leftValue.day;
        const rightDay = rightValue.day;
        switch (op) {
          case '=':
            return leftDay === rightDay;
          case '!=':
            return leftDay !== rightDay;
          case '<':
            return leftDay < rightDay;
          case '<=':
            return leftDay <= rightDay;
          case '>':
            return leftDay > rightDay;
          case '>=':
            return leftDay >= rightDay;
        }
      }
      if (op === '=') {
        return equal(leftValue, rightValue);
      }
      if (op === '!=') {
        return !equal(leftValue, rightValue);
      }
      const comparison = compare(leftValue, rightValue);
      switch (op) {
        case '<':
          return comparison < 0;
        case '<=':
          return comparison <= 0;
        case '>':
          return comparison > 0;
        case '>=':
          return comparison >= 0;
      }
    };
  }
  return (row) => {
    const rawLeft = left(row);
    const rawRight = right(row);
    const leftValue = target ? promoteValue(rawLeft, target) : rawLeft;
    const rightValue = target ? promoteValue(rawRight, target) : rawRight;
    if (leftValue === null || rightValue === null) {
      return null;
    }
    if (op === '=') {
      return equal(leftValue, rightValue);
    }
    if (op === '!=') {
      return !equal(leftValue, rightValue);
    }
    const comparison = compare(leftValue, rightValue);
    switch (op) {
      case '<':
        return comparison < 0;
      case '<=':
        return comparison <= 0;
      case '>':
        return comparison > 0;
      case '>=':
        return comparison >= 0;
    }
  };
}

function likeEvaluator<Input>(
  op: 'LIKE' | 'NOT LIKE' | 'ILIKE' | 'NOT ILIKE',
  expression: Extract<Expr, { type: 'binary' }>,
  left: Evaluate<Input>,
  right: Evaluate<Input>,
): Evaluate<Input> {
  const ignoreCase = op.endsWith('ILIKE');
  const negate = op.startsWith('NOT');
  const escape = expression.escape ?? '\\';
  const normalizedPattern = (pattern: string) =>
    ignoreCase ? pattern.toLowerCase() : pattern;
  const normalizedValue = (value: string) =>
    ignoreCase ? value.toLowerCase() : value;
  const constant =
    expression.right.type === 'string'
      ? constantLike(normalizedPattern(expression.right.value), escape, false)
      : undefined;
  if (constant) {
    return (row) => {
      const value = left(row);
      if (value === null) {
        return null;
      }
      if (typeof value !== 'string') {
        throw invalidArgument('LIKE expects string operands');
      }
      return constant(normalizedValue(value)) !== negate;
    };
  }
  return (row) => {
    const value = left(row);
    const pattern = right(row);
    if (value === null || pattern === null) {
      return null;
    }
    if (typeof value !== 'string' || typeof pattern !== 'string') {
      throw invalidArgument('LIKE expects string operands');
    }
    return likePattern(normalizedPattern(pattern), escape, false)
      .test(normalizedValue(value)) !== negate;
  };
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
  if (op === 'IN' || op === 'NOT IN') {
    return membershipEvaluator(
      op,
      expression,
      compile,
      typeOf,
      empty,
      left,
    );
  }
  const right = compile(expression.right);
  switch (op) {
    case 'AND':
    case 'OR':
      requireBooleanType(typeOf(expression.left), true);
      requireBooleanType(typeOf(expression.right), true);
      return logical(op, left, right);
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
      const distinct = op === 'IS DISTINCT FROM';
      return (row) => {
        const rawLeft = left(row);
        const rawRight = right(row);
        const leftValue = target ? promoteValue(rawLeft, target) : rawLeft;
        const rightValue = target ? promoteValue(rawRight, target) : rawRight;
        if (leftValue === null || rightValue === null) {
          return (leftValue === rightValue) !== distinct;
        }
        return (equal(leftValue, rightValue) === true) !== distinct;
      };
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
    case 'NOT ILIKE':
      return likeEvaluator(op, expression, left, right);
  }
  throw new SqlError(
    'UNSUPPORTED_FEATURE',
    `Unsupported binary operator: ${op}`,
  );
}
