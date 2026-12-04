import { invalidArgument, SqlError } from '../shared/errors.ts';
import {
  nanosecondsPerHour,
  nanosecondsPerMicrosecond,
  nanosecondsPerMillisecond,
  nanosecondsPerMinute,
  nanosecondsPerSecond,
  signed32Bits,
  signed64Bits,
} from '../values/constants.ts';
import {
  nanosPerDay, timestamp, timestampMillis,
} from '../values/timestamp.ts';
import {
  checkComparable,
  comparisonCoercion,
  decimal,
  equal,
  exactInteger,
  formatDecimal,
  isDate,
  isDecimal,
  isInterval,
  isList,
  isTimestamp,
  promoteValue,
  power10,
  roundDecimal,
  signedInteger,
  sqlString,
} from '../values/values.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import type { DecimalType } from '../values/decimal-type.ts';
import type { IcebergFieldType } from '../table-source/source.ts';
import {
  interval,
  isCalendarInterval,
  isIntervalType,
} from '../values/interval.ts';
import { arity, requireType, strict } from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';
import { sparkScalar } from './spark-scalar.ts';
import { sparkDoubleString, sparkFloatString } from './expression-cast.ts';
import { jsonScalarCall } from './json-scalar.ts';
import { requireValue } from '../shared/require-value.ts';
import {
  checkStringLength,
  defaultMaxStringLength,
} from '../runtime/limits.ts';
import { greatestLeastCall } from './scalar-extremum.ts';
import { collectionLength } from './scalar-collection.ts';

const numeric = new Set<SqlType>([
  'integer',
  'bigint',
  'decimal',
  'double',
  'unknown',
]);
const text = new Set<SqlType>(['string', 'unknown']);
const textCoercible = new Set<SqlType>([
  'string', 'integer', 'bigint', 'decimal', 'double', 'boolean',
  'date', 'timestamp', 'timestamptz', 'unknown',
]);
const temporal = new Set<SqlType>([
  'timestamp',
  'timestamptz',
  'date',
  'string',
  'unknown',
]);

function trim(
  value: string,
  characters: string,
  trimLeft: boolean,
  trimRight: boolean,
): string {
  if (characters === ' ') {
    if (trimLeft && trimRight) {
      return value.replace(/^ +| +$/g, '');
    }
    return value.replace(trimLeft ? /^ +/ : / +$/, '');
  }
  const removable = new Set(characters);
  const points = Array.from(value);
  let first = 0,
    last = points.length;
  while (
    trimLeft && first < last &&
    removable.has(requireValue(points[first], 'Missing trim character'))
  ) {
    first++;
  }
  while (
    trimRight && first < last &&
    removable.has(requireValue(points[last - 1], 'Missing trim character'))
  ) {
    last--;
  }
  return points.slice(first, last).join('');
}

function round(
  value: Exclude<SqlValue, null>,
  scale: number,
  type: SqlType,
  halfEven = false,
): SqlValue {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return value;
  }
  const exact = isDecimal(value) ? value : decimal(String(value));
  const rounded = halfEven
    ? roundHalfEven(exact, scale)
    : roundDecimal(exact, scale);
  if (type === 'integer') {
    return Number(signedInteger(rounded.coefficient, signed32Bits));
  }
  if (typeof value === 'bigint') {
    return signedInteger(rounded.coefficient, signed64Bits);
  }
  if (typeof value === 'number') {
    return Number(formatDecimal(rounded));
  }
  return rounded;
}

function roundHalfEven(value: ReturnType<typeof decimal>, scale: number) {
  if (scale >= value.scale) {
    return value;
  }
  const shift = value.scale - scale;
  const divisor = power10(shift);
  const remainder = value.coefficient % divisor;
  let coefficient = value.coefficient / divisor;
  const magnitude = remainder < 0n ? -remainder : remainder;
  if (
    magnitude * 2n > divisor ||
    (magnitude * 2n === divisor &&
      (coefficient < 0n ? -coefficient : coefficient) % 2n !== 0n)
  ) {
    coefficient += value.coefficient < 0n ? -1n : 1n;
  }
  const outputScale = Math.max(0, scale);
  return decimal(
    scale < 0 ? coefficient * power10(-scale) : coefficient,
    outputScale,
  );
}

const truncationUnits: Readonly<Record<string, bigint>> = {
  microsecond: nanosecondsPerMicrosecond,
  millisecond: nanosecondsPerMillisecond,
  second: nanosecondsPerSecond,
  minute: nanosecondsPerMinute,
  hour: nanosecondsPerHour,
  day: nanosPerDay,
  dd: nanosPerDay,
};

function floor(value: bigint, unit: bigint): bigint {
  return value - (((value % unit) + unit) % unit);
}

function truncationTimestamp(value: Exclude<SqlValue, null>) {
  if (isTimestamp(value)) {
    return value;
  }
  if (isDate(value)) {
    return timestamp(BigInt(value.day) * nanosPerDay);
  }
  const text = String(value);
  const input = /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00` : text;
  return timestamp(timestamp(input).epochNanoseconds);
}

function truncateTimestamp(
  format: string,
  value: Exclude<SqlValue, null>,
): SqlValue {
  const unit = format.toLowerCase();
  const fixed = Object.hasOwn(truncationUnits, unit)
    ? truncationUnits[unit]
    : undefined;
  const year = ['year', 'yyyy', 'yy'].includes(unit);
  const month = ['month', 'mm', 'mon'].includes(unit);
  if (!fixed && !year && !month && unit !== 'week' && unit !== 'quarter') {
    return null;
  }
  const time = truncationTimestamp(value);
  if (fixed) {
    return timestamp(floor(time.epochNanoseconds, fixed), time.withTimeZone);
  }
  if (unit === 'week') {
    const shift = 3n * nanosPerDay;
    return timestamp(
      floor(time.epochNanoseconds + shift, 7n * nanosPerDay) - shift,
      time.withTimeZone,
    );
  }
  const input = new Date(Number(timestampMillis(time)));
  const result = new Date(0);
  const currentMonth = input.getUTCMonth();
  const quarterStart = Math.floor(currentMonth / 3) * 3;
  const monthStart = month ? currentMonth : quarterStart;
  const startMonth = year ? 0 : monthStart;
  const valueMs = result.setUTCFullYear(
    input.getUTCFullYear(),
    startMonth,
    1,
  );
  if (!Number.isSafeInteger(valueMs)) {
    throw new SqlError(
      'NUMERIC_OUT_OF_RANGE',
      'DATE_TRUNC result is outside the supported calendar range',
    );
  }
  return timestamp(
    BigInt(valueMs) * nanosecondsPerMillisecond,
    time.withTimeZone,
  );
}

export function concatCall(
  args: readonly SqlType[],
  maximum = defaultMaxStringLength,
  floatArguments?: readonly boolean[],
): ScalarCall {
  if (args.includes('list')) {
    if (args.some((type) => type !== 'list' && type !== 'unknown')) {
      throw invalidArgument('CONCAT expects strings or lists');
    }
    return strict('list', (values) => ({
      kind: 'list',
      elements: values.flatMap((value) => {
        if (!isList(value)) {
          throw invalidArgument('CONCAT expects lists');
        }
        return value.elements;
      }),
    }));
  }
  if (args.includes('map') || args.includes('struct')) {
    throw invalidArgument('CONCAT expects strings or lists');
  }
  return strict('string', (values) => {
    const parts = values.map((value, index) => {
      if (typeof value !== 'number' || args[index] !== 'double') {
        return sqlString(value);
      }
      return floatArguments?.[index]
        ? sparkFloatString(value)
        : sparkDoubleString(value);
    });
    let length = 0;
    for (const part of parts) {
      length += part.length;
      checkStringLength(length, maximum, 'concat');
    }
    return parts.join('');
  });
}

function scalarText(
  value: Exclude<SqlValue, null>,
  type: SqlType | undefined,
  float: boolean | undefined,
): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' && type === 'double') {
    return float ? sparkFloatString(value) : sparkDoubleString(value);
  }
  return sqlString(value);
}

function textCall(
  name: string,
  args: readonly SqlType[],
  floatArguments?: readonly boolean[],
): ScalarCall {
  arity(name, args, 1);
  requireType(name, args, textCoercible, 'string');
  const length = name.endsWith('length');
  return strict(length ? 'integer' : 'string', ([value]) => {
    const input = scalarText(
      requireValue(value, `Missing ${name} argument`),
      args[0],
      floatArguments?.[0],
    );
    if (name === 'lower') {
      return input.toLowerCase();
    }
    if (name === 'upper') {
      return input.toUpperCase();
    }
    let count = 0;
    for (const _ of input) {
      count++;
    }
    return count;
  });
}

function unixMicrosCall(args: readonly SqlType[]): ScalarCall {
  const name = 'unix_micros';
  arity(name, args, 1);
  requireType(
    name,
    args,
    new Set<SqlType>(['timestamp', 'timestamptz', 'unknown']),
    'timestamp',
  );
  return strict('bigint', ([value]) => {
    if (value === undefined || !isTimestamp(value)) {
      throw invalidArgument('UNIX_MICROS expects a timestamp');
    }
    return floor(
      value.epochNanoseconds,
      nanosecondsPerMicrosecond,
    ) / nanosecondsPerMicrosecond;
  });
}

function specializedCall(
  name: string,
  args: readonly SqlType[],
  maximum: number,
  floatArguments?: readonly boolean[],
): ScalarCall | undefined {
  switch (name) {
    case 'array_length':
    case 'cardinality':
      return collectionLength(name, args);
    case 'unix_micros':
      return unixMicrosCall(args);
    case 'concat':
      return concatCall(args, maximum, floatArguments);
    default:
      return undefined;
  }
}

function nullIf(args: readonly SqlType[]): ScalarCall {
  const [first = 'unknown', second = 'unknown'] = args;
  arity('nullif', args, 2);
  checkComparable(first, second);
  const target = comparisonCoercion([first, second]);
  return {
    type: first,
    evaluate([value = null, other = null]) {
      const left = target ? promoteValue(value, target) : value;
      const right = target ? promoteValue(other, target) : other;
      return equal(left, right) === true ? null : value;
    },
  };
}

function dateTruncCall(
  args: readonly SqlType[],
  formatType: SqlType,
  valueType: SqlType,
): ScalarCall {
  arity('date_trunc', args, 2);
  requireType('date_trunc', [formatType], text, 'string format');
  requireType('date_trunc', [valueType], temporal, 'date or timestamp');
  return strict(
    valueType === 'timestamptz' ? 'timestamptz' : 'timestamp',
    ([format, value]) => {
      if (typeof format !== 'string' || value === undefined) {
        throw invalidArgument('DATE_TRUNC expects a string format');
      }
      return truncateTimestamp(format, value);
    },
  );
}

function trimCall(
  name: string,
  args: readonly SqlType[],
  floatArguments: readonly boolean[] | undefined,
): ScalarCall {
  arity(name, args, 1, 2);
  requireType(name, args, text, 'string');
  return strict('string', ([value, characters = ' ']) =>
    trim(
      scalarText(
        requireValue(value, `Missing ${name} argument`),
        args[0],
        floatArguments?.[0],
      ),
      scalarText(
        requireValue(characters, `Missing ${name} trim characters`),
        args[1],
        floatArguments?.[1],
      ),
      name !== 'rtrim',
      name !== 'ltrim',
    ));
}

function absoluteCall(
  name: string,
  args: readonly SqlType[],
): ScalarCall {
  const [type = 'unknown'] = args;
  arity(name, args, 1);
  if (!isIntervalType(type)) {
    requireType(name, args, numeric, 'numeric or interval');
  }
  return strict(type, ([value]) => {
    if (value === undefined) {
      throw invalidArgument('ABS expects a numeric value');
    }
    if (isInterval(value)) {
      if (isCalendarInterval(value)) {
        throw invalidArgument('ABS does not support calendar_interval');
      }
      return value.value < 0n ? interval(-value.value, value.type) : value;
    }
    if (isDecimal(value)) {
      return value.coefficient < 0n
        ? decimal(-value.coefficient, value.scale)
        : value;
    }
    if (typeof value === 'bigint') {
      return value < 0n ? signedInteger(-value, signed64Bits) : value;
    }
    if (typeof value === 'number') {
      const magnitude = Math.abs(value);
      return type === 'integer'
        ? Number(signedInteger(exactInteger(magnitude), signed32Bits))
        : magnitude;
    }
    throw invalidArgument('ABS expects a numeric value');
  });
}

function roundCall(
  name: string,
  args: readonly SqlType[],
): ScalarCall {
  const [type = 'unknown'] = args;
  arity(name, args, 1, 2);
  requireType(name, args, numeric, 'numeric');
  return strict(type, ([value, places = 0]) => {
    if (value === undefined) {
      throw invalidArgument('ROUND expects a numeric value');
    }
    const scale = Number(signedInteger(exactInteger(places), signed32Bits));
    return round(value, scale, type, name === 'bround');
  });
}

export function scalarCall(
  name: string,
  args: readonly SqlType[],
  maxStringLength = defaultMaxStringLength,
  floatArguments?: readonly boolean[],
  literalArguments?: readonly (string | undefined)[],
  decimalResultType?: DecimalType,
  argumentNames?: readonly string[],
  argumentFields?: readonly (IcebergFieldType | undefined)[],
): ScalarCall | undefined {
  const json = jsonScalarCall(name, args, literalArguments);
  if (json) {
    return json;
  }
  const [first = 'unknown', second = 'unknown'] = args;
  const specialized = specializedCall(
    name, args, maxStringLength, floatArguments,
  );
  if (specialized) {
    return specialized;
  }
  switch (name) {
    case 'lower':
    case 'upper':
    case 'length':
    case 'char_length':
    case 'character_length':
      return textCall(name, args, floatArguments);
    case 'trim':
    case 'btrim':
    case 'ltrim':
    case 'rtrim':
      return trimCall(name, args, floatArguments);
    case 'nullif':
      return nullIf(args);
    case 'greatest':
    case 'least':
      return greatestLeastCall(name, args);
    case 'abs':
      return absoluteCall(name, args);
    case 'round':
    case 'bround':
      return roundCall(name, args);
    case 'date_trunc':
      return dateTruncCall(args, first, second);
    default:
      return sparkScalar(
        name,
        args,
        maxStringLength,
        floatArguments,
        decimalResultType,
        argumentNames,
        argumentFields,
      );
  }
}
