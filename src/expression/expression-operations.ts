import { invalidArgument, SqlError } from '../shared/errors.ts';
import {
  maximumTimestampPrecision, microsecondPrecision, millisecondsPerDay,
} from '../values/constants.ts';
import type { IntervalField } from '../values/interval.ts';
import { requireValue } from '../shared/require-value.ts';
import type { Expr } from '../parser/ast.ts';
import {
  arithmetic,
  checkComparable,
  comparisonCoercion,
  compare,
  decimal,
  decimalAtScale,
  dateParts,
  equal,
  isDate,
  isInterval,
  isTimestamp,
  promoteValue,
  sqlNumber,
  sqlString,
  truth,
} from '../values/values.ts';
import { timestampParts } from '../values/timestamp.ts';
import { sparkDoubleString, sparkFloatString } from './expression-cast.ts';
import { scalarCall } from './scalar.ts';
import { interval, intervalField } from '../values/interval.ts';
import type { Evaluate } from './expression-columns.ts';
import type { Compile, DecimalTypeOf, TypeOf } from './expression-context.ts';
import {
  floatingDecimalType, promoteDecimalValue,
} from '../values/decimal-type.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import { requireBooleanType } from './expression-boolean-type.ts';

const datePartCacheCapacity = 4_096;

function resultConversion(
  expression: Expr,
  type: SqlType,
  decimalTypeOf: DecimalTypeOf,
) {
  const fixed =
    type === 'decimal'
      ? decimalTypeOf(expression)
      : undefined;
  return (value: SqlValue) =>
    fixed ? promoteDecimalValue(value, fixed) : promoteValue(value, type);
}

export function bindUnary<Input>(
  expression: Extract<Expr, { type: 'unary' }>,
  compile: Compile<Input>,
  typeOf: TypeOf,
  decimalTypeOf: DecimalTypeOf,
): Evaluate<Input> {
  const value = compile(expression.operand);
  switch (expression.op) {
    case '+':
      return value;
    case '-': {
      const type = typeOf(expression);
      const decimalType = type === 'decimal'
        ? decimalTypeOf(expression)
        : undefined;
      return (row) => {
        const operand = value(row);
        if (type === 'double' && typeof operand === 'number') {
          return -operand;
        }
        return isInterval(operand)
          ? interval(-operand.value, operand.type)
          : arithmetic('-', 0, operand, type, decimalType);
      };
    }
    case 'NOT':
      requireBooleanType(typeOf(expression.operand));
      return (row) => {
        const test = truth(value(row));
        return test === null ? null : !test;
      };
    case 'IS NULL':
      return (row) => value(row) === null;
    case 'IS NOT NULL':
      return (row) => value(row) !== null;
    case 'IS TRUE':
      requireBooleanType(typeOf(expression.operand));
      return (row) => truth(value(row)) === true;
    case 'IS FALSE':
      requireBooleanType(typeOf(expression.operand));
      return (row) => truth(value(row)) === false;
    case 'IS NOT TRUE':
      requireBooleanType(typeOf(expression.operand));
      return (row) => truth(value(row)) !== true;
    case 'IS NOT FALSE':
      requireBooleanType(typeOf(expression.operand));
      return (row) => truth(value(row)) !== false;
  }
}

export function bindTernary<Input>(
  expression: Extract<Expr, { type: 'ternary' }>,
  compile: Compile<Input>,
  typeOf: TypeOf,
): Evaluate<Input> {
  const value = compile(expression.value);
  const lower = compile(expression.lo);
  const upper = compile(expression.hi);
  const type = typeOf(expression.value);
  const lowType = typeOf(expression.lo);
  const highType = typeOf(expression.hi);
  checkComparable(type, lowType);
  checkComparable(type, highType);
  const lowTarget = comparisonCoercion([type, lowType]);
  const highTarget = comparisonCoercion([type, highType]);
  const negate = expression.op === 'NOT BETWEEN';
  return (row) => {
    const item = value(row);
    const low = lower(row);
    const high = upper(row);
    if (item === null) {
      return null;
    }
    if (
      (low !== null &&
        compare(
          lowTarget ? promoteValue(item, lowTarget) : item,
          lowTarget ? promoteValue(low, lowTarget) : low,
        ) < 0) ||
      (high !== null &&
        compare(
          highTarget ? promoteValue(item, highTarget) : item,
          highTarget ? promoteValue(high, highTarget) : high,
        ) > 0)
    ) {
      return negate;
    }
    return low === null || high === null ? null : !negate;
  };
}

export function bindCase<Input>(
  expression: Extract<Expr, { type: 'case' }>,
  compile: Compile<Input>,
  typeOf: TypeOf,
  decimalTypeOf: DecimalTypeOf,
): Evaluate<Input> {
  const type = typeOf(expression);
  const convert = resultConversion(expression, type, decimalTypeOf);
  const base = expression.value ? compile(expression.value) : undefined;
  const choices = expression.whens.map(({ when, value }) => {
    let target: SqlType | undefined;
    if (expression.value) {
      const base = typeOf(expression.value);
      const candidate = typeOf(when);
      checkComparable(base, candidate);
      target = comparisonCoercion([base, candidate]);
    } else {
      requireBooleanType(typeOf(when));
    }
    return { when: compile(when), value: compile(value), target };
  });
  const otherwise = expression.else ? compile(expression.else) : () => null;
  return (row) => {
    const key = base?.(row) ?? null;
    for (const { when, value, target } of choices) {
      const test = when(row);
      const matches = base
        ? equal(
            target ? promoteValue(key, target) : key,
            target ? promoteValue(test, target) : test,
          )
        : truth(test);
      if (matches === true) {
        return convert(value(row));
      }
    }
    return convert(otherwise(row));
  };
}

function extractDatePart(
  parts: ReturnType<typeof dateParts>,
  field: Exclude<IntervalField, 'second'>,
): number {
  switch (field) {
    case 'year':
      return parts.year;
    case 'month':
      return parts.month;
    case 'day':
      return parts.day;
    case 'hour':
    case 'minute':
      return 0;
  }
}

export function bindExtract<Input>(
  expression: Extract<Expr, { type: 'extract' }>,
  compile: Compile<Input>,
): Evaluate<Input> {
  const field = expression.field.name;
  if (
    field !== 'epoch' &&
    field !== 'year' &&
    field !== 'month' &&
    field !== 'day' &&
    field !== 'hour' &&
    field !== 'minute' &&
    field !== 'second'
  ) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      `Unsupported EXTRACT field: ${field}`,
    );
  }
  const read = compile(expression.from);
  const dates = new Map<number, number>();
  return (row) => {
    const value = read(row);
    if (value === null) {
      return null;
    }
    if (field === 'epoch') {
      if (isDate(value)) {
        return decimal(
          BigInt(value.day) * BigInt(millisecondsPerDay),
          3,
        );
      }
      if (isTimestamp(value)) {
        return decimal(value.epochNanoseconds, 9);
      }
      throw invalidArgument('EXTRACT EPOCH expects a date or timestamp');
    }
    if (isInterval(value)) {
      const part = intervalField(value, field);
      return field === 'second'
        ? decimal(part, microsecondPrecision)
        : Number(part);
    }
    if (isDate(value)) {
      if (field === 'second') {
        return decimal(0n, maximumTimestampPrecision);
      }
      const cached = dates.get(value.day);
      if (cached !== undefined) {
        return cached;
      }
      const part = extractDatePart(dateParts(value), field);
      if (dates.size < datePartCacheCapacity) {
        dates.set(value.day, part);
      }
      return part;
    }
    if (!isTimestamp(value)) {
      throw invalidArgument('EXTRACT expects a date, timestamp or interval');
    }
    const parts = timestampParts(value);
    return field === 'second'
      ? decimal(parts.second, maximumTimestampPrecision)
      : parts[field];
  };
}

export function bindSubstring<Input>(
  expression: Extract<Expr, { type: 'substring' }>,
  compile: Compile<Input>,
  typeOf: TypeOf,
  isFloat: (expression: Expr) => boolean,
): Evaluate<Input> {
  const valueType = typeOf(expression.value);
  if (!['string', 'double', 'unknown'].includes(valueType)) {
    throw invalidArgument('SUBSTRING expects a string');
  }
  const read = compile(expression.value);
  const start = expression.from ? compile(expression.from) : () => 1;
  const length = expression.for ? compile(expression.for) : undefined;
  return (row) => {
    const value = read(row);
    const from = start(row);
    const count = length ? length(row) : undefined;
    if (value === null || from === null || count === null) {
      return null;
    }
    let input: string;
    if (typeof value === 'string') {
      input = value;
    } else if (
      typeof value === 'number' && typeOf(expression.value) === 'double'
    ) {
      input = isFloat(expression.value)
        ? sparkFloatString(value)
        : sparkDoubleString(value);
    } else {
      input = sqlString(value);
    }
    const characters = Array.from(input);
    const position = Math.trunc(sqlNumber(from));
    const offset = position < 0 ? characters.length + position
      : Math.max(0, position - 1);
    const first = Math.max(0, offset);
    const end = count === undefined ? undefined
      : Math.max(first, offset + Math.trunc(sqlNumber(count)));
    return characters.slice(first, end).join('');
  };
}

function bindRoundingScale<Input>(
  args: Evaluate<Input>[],
  places: SqlValue,
  name: string,
  operandType: SqlType | undefined,
  single: boolean,
): void {
  if (places === null) {
    throw invalidArgument(`${name.toUpperCase()} scale must be non-null`);
  }
  args[1] = () => places;
  if (name !== 'round' && operandType === 'double') {
    const { precision, scale } = floatingDecimalType(single);
    const read = requireValue(args[0], 'Expected a rounding operand');
    args[0] = (row) => {
      const value = read(row);
      return value === null ? null
        : decimalAtScale(decimal(String(value)), precision, scale, true);
    };
  }
}

interface CallOptions {
  readonly decimalTypeOf: DecimalTypeOf;
  readonly isConstant: (expression: Expr) => boolean;
  readonly isFloat: (expression: Expr) => boolean;
  readonly maxStringLength?: number | undefined;
}

function bindScalarCall<Input>(
  expression: Extract<Expr, { type: 'call' }>,
  compile: Compile<Input>,
  typeOf: TypeOf,
  empty: Input,
  { decimalTypeOf, isConstant, isFloat, maxStringLength }: CallOptions,
): Evaluate<Input> | undefined {
  const name = expression.function.name;
  const argumentTypes = expression.args.map(typeOf);
  const bound = scalarCall(
    name,
    argumentTypes,
    maxStringLength,
    expression.args.map(isFloat),
    expression.args.map((argument) =>
      argument.type === 'string' ? argument.value : undefined,
    ),
  );
  if (bound) {
    const args = expression.args.map(compile);
    const [operand, scale] = expression.args;
    const rounding = ['round', 'floor', 'ceil', 'ceiling'].includes(name);
    const single = rounding && argumentTypes[0] === 'double' &&
      operand !== undefined && isFloat(operand);
    if (scale && rounding) {
      if (!isConstant(scale)) {
        throw invalidArgument(`${name.toUpperCase()} scale must be constant`);
      }
      const places = requireValue(args[1], 'Expected a scale')(empty);
      if (places === null && name === 'round') {
        return () => null;
      }
      bindRoundingScale(args, places, name, argumentTypes[0], single);
    }
    const convert =
      bound.type === 'decimal'
        ? resultConversion(expression, bound.type, decimalTypeOf)
        : undefined;
    if (name === 'nullif') {
      const first = requireValue(args[0], 'Expected first NULLIF argument');
      const second = requireValue(args[1], 'Expected second NULLIF argument');
      return (row) => {
        const value = first(row);
        if (value === null) {
          return null;
        }
        const result = bound.evaluate([value, second(row)]);
        return convert ? convert(result) : result;
      };
    }
    return (row) => {
      const value = bound.evaluate(args.map((evaluate) => evaluate(row)));
      if (name === 'round' && single && typeof value === 'number') {
        return Math.fround(value);
      }
      return convert ? convert(value) : value;
    };
  }
}

export function bindCall<Input>(
  expression: Extract<Expr, { type: 'call' }>,
  compile: Compile<Input>,
  typeOf: TypeOf,
  empty: Input,
  options: CallOptions,
): Evaluate<Input> {
  const { decimalTypeOf } = options;
  const name = expression.function.name;
  if (expression.over) {
    throw invalidArgument(
      'Window functions are available in SELECT and ORDER BY',
    );
  }
  if (name === 'grouping' || name === 'grouping_id') {
    throw invalidArgument(
      `${name.toUpperCase()} requires GROUPING SETS, ROLLUP or CUBE`,
    );
  }
  if (expression.distinct || expression.filter) {
    throw invalidArgument('DISTINCT and FILTER require an aggregate function');
  }
  if (expression.ignoreNulls !== undefined) {
    throw invalidArgument(
      'Null treatment requires a supported aggregate or window function',
    );
  }
  if (name === 'nvl' || name === 'ifnull' || name === 'coalesce') {
    if (
      name === 'coalesce'
        ? !expression.args.length
        : expression.args.length !== 2
    ) {
      throw invalidArgument(`Invalid arguments for ${name.toUpperCase()}`);
    }
    const convert = resultConversion(
      expression,
      typeOf(expression),
      decimalTypeOf,
    );
    const args = expression.args.map(compile);
    return (row) => {
      for (const evaluate of args) {
        const value = evaluate(row);
        if (value !== null) {
          return convert(value);
        }
      }
      return null;
    };
  }
  if (name === 'if') {
    const [condition, yes, no] = expression.args.map(compile);
    if (!condition || !yes || !no || expression.args.length !== 3) {
      throw invalidArgument('IF expects three arguments');
    }
    const convert = resultConversion(
      expression,
      typeOf(expression),
      decimalTypeOf,
    );
    return (row) =>
      convert((truth(condition(row)) === true ? yes : no)(row));
  }
  const evaluate = bindScalarCall(
    expression, compile, typeOf, empty, options,
  );
  if (evaluate) {
    return evaluate;
  }
  throw new SqlError(
    'UNSUPPORTED_FEATURE',
    'Unsupported call in this expression: ' + name,
  );
}
