import { invalidArgument, SqlError } from '../shared/errors.ts';
import {
  microsecondPrecision, millisecondsPerDay, nanosecondsPerMicrosecond,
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
  truth,
} from '../values/values.ts';
import {
  timestamp, timestampDay, timestampParts,
} from '../values/timestamp.ts';
import { scalarCall } from './scalar.ts';
import type { IcebergFieldType } from '../table-source/source.ts';
import { expressionOutputName } from './expression-types.ts';
import {
  interval,
  intervalField,
  isCalendarInterval,
  makeCalendarInterval,
} from '../values/interval.ts';
import type { Evaluate } from './expression-columns.ts';
import type { Compile, DecimalTypeOf, TypeOf } from './expression-context.ts';
import {
  floatingDecimalType, promoteDecimalValue,
} from '../values/decimal-type.ts';
import type { SqlDate, SqlType, SqlValue } from '../values/values.ts';
import { requireBooleanType } from './expression-boolean-type.ts';
import { extractDatePart } from './expression-extract-date-part.ts';
import type { ExtractDateField } from './expression-extract-date-part.ts';
export { bindSubstring } from './expression-substring.ts';

const datePartCacheCapacity = 4_096;

function isIntervalField(field: string): field is IntervalField {
  return field === 'year' || field === 'month' || field === 'day' ||
    field === 'hour' || field === 'minute' || field === 'second';
}

function isExtractDateField(field: string): field is ExtractDateField {
  return field === 'year' || field === 'month' || field === 'quarter' ||
    field === 'day' || field === 'week' || field === 'dow' ||
    field === 'dayofweek' || field === 'isodow' ||
    field === 'dayofweek_iso' || field === 'doy' || field === 'dayofyear' ||
    field === 'hour' || field === 'minute';
}

type DerivedDateField =
  | 'quarter'
  | 'week'
  | 'dow'
  | 'dayofweek'
  | 'isodow'
  | 'dayofweek_iso'
  | 'doy'
  | 'dayofyear';

function isDerivedDateField(field: string): field is DerivedDateField {
  return field === 'quarter' || field === 'week' || field === 'dow' ||
    field === 'dayofweek' || field === 'isodow' ||
    field === 'dayofweek_iso' || field === 'doy' || field === 'dayofyear';
}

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
        if (isInterval(operand)) {
          return isCalendarInterval(operand)
            ? makeCalendarInterval(
                -operand.months, -operand.days, -operand.microseconds,
              )
            : interval(-operand.value, operand.type);
        }
        return arithmetic('-', 0, operand, type, decimalType);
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

export function bindExtract<Input>(
  expression: Extract<Expr, { type: 'extract' }>,
  compile: Compile<Input>,
): Evaluate<Input> {
  const field = expression.field.name;
  if (
    field !== 'epoch' && field !== 'second' &&
    !isIntervalField(field) && !isExtractDateField(field)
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
      if (!isIntervalField(field)) {
        throw invalidArgument(`Cannot extract ${field} from an interval`);
      }
      const part = intervalField(value, field);
      return field === 'second'
        ? decimal(part, microsecondPrecision)
        : Number(part);
    }
    if (isDate(value)) {
      if (field === 'second') {
        return decimal(0n, microsecondPrecision);
      }
      if (!isExtractDateField(field)) {
        throw invalidArgument(`Cannot extract ${field} from a date`);
      }
      const cached = dates.get(value.day);
      if (cached !== undefined) {
        return cached;
      }
      const part = extractDatePart(
        dateParts(value), field, value,
      );
      if (dates.size < datePartCacheCapacity) {
        dates.set(value.day, part);
      }
      return part;
    }
    if (!isTimestamp(value)) {
      throw invalidArgument('EXTRACT expects a date, timestamp or interval');
    }
    const parts = timestampParts(value);
    const timestampDate: SqlDate = {
      kind: 'date',
      day: timestampDay(value),
    };
    if (isDerivedDateField(field)) {
      return extractDatePart(
        dateParts(timestampDate),
        field,
        timestampDate,
      );
    }
    switch (field) {
      case 'second':
        return decimal(
          parts.second / nanosecondsPerMicrosecond, microsecondPrecision,
        );
      case 'hour':
        return parts.hour;
      case 'minute':
        return parts.minute;
      case 'year':
        return parts.year;
      case 'month':
        return parts.month;
      default:
        return parts.day;
    }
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
  readonly fieldTypeOf?: (expression: Expr) => IcebergFieldType | undefined;
  readonly maxStringLength?: number | undefined;
}

function bindScalarCall<Input>(
  expression: Extract<Expr, { type: 'call' }>,
  compile: Compile<Input>,
  typeOf: TypeOf,
  empty: Input,
  {
    decimalTypeOf, isConstant, isFloat, fieldTypeOf, maxStringLength,
  }: CallOptions,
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
    name === 'try_divide' ? decimalTypeOf(expression) : undefined,
    name === 'struct'
      ? expression.args.map(expressionOutputName)
      : undefined,
    fieldTypeOf && (name === 'hash' || name === 'concat_ws')
      ? expression.args.map(fieldTypeOf)
      : undefined,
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
  if (expression.timestampFallback !== undefined) {
    const value = timestamp(expression.timestampFallback, true);
    return () => value;
  }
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
