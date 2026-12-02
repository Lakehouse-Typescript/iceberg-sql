import { SqlError } from '../shared/errors.ts';
import { arity, requireType, strict } from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';
import { requireValue } from '../shared/require-value.ts';
import { timestampDay } from '../values/timestamp.ts';
import { isIntervalType } from '../values/interval.ts';
import {
  maximumDecimalPrecision, maximumSigned64, minimumSigned64, signed32Bits,
  signed64LimitNumber,
} from '../values/constants.ts';
import {
  addMonths,
  arithmetic,
  arithmeticType,
  castDate,
  castInteger,
  compare,
  date,
  decimal,
  exactInteger,
  isDate,
  isDecimal,
  isTimestamp,
  power10,
  promoteValue,
  signedInteger,
  sqlNumber,
  sqlString,
} from '../values/values.ts';
import { castFloating } from '../values/values-string.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import { regexCall } from './spark-regex.ts';
import { stringCall } from './spark-string.ts';

const numeric = new Set<SqlType>([
  'integer',
  'bigint',
  'decimal',
  'double',
  'string',
  'unknown',
]);
const numericOrInterval = new Set<SqlType>([
  ...numeric,
  'interval year', 'interval year to month', 'interval month',
  'interval day', 'interval day to hour', 'interval day to minute',
  'interval day to second', 'interval hour', 'interval hour to minute',
  'interval hour to second', 'interval minute', 'interval minute to second',
  'interval second',
]);
const dates = new Set<SqlType>([
  'date',
  'timestamp',
  'timestamptz',
  'string',
  'unknown',
]);
const integer = new Set<SqlType>([
  'integer', 'bigint', 'string', 'unknown',
]);

function day(value: Exclude<SqlValue, null>): number {
  if (isDate(value)) {
    return value.day;
  }
  if (isTimestamp(value)) {
    return timestampDay(value);
  }
  return castDate(sqlString(value)).day;
}

function floating(value: Exclude<SqlValue, null>): number {
  return typeof value === 'string' ? castFloating(value) : sqlNumber(value);
}

function scaleFloorOrCeil(
  value: Exclude<SqlValue, null>,
  ceil: boolean,
  places: number,
): SqlValue {
  const input = isDecimal(value) ? value : decimal(sqlString(value));
  if (places >= input.scale) {
    return input;
  }
  if (places < -maximumDecimalPrecision) {
    if (
      (ceil && input.coefficient > 0n) ||
      (!ceil && input.coefficient < 0n)
    ) {
      throw new SqlError(
        'NUMERIC_OUT_OF_RANGE',
        'Decimal exceeds target precision',
      );
    }
    return decimal(0n);
  }
  const unit = power10(input.scale - places);
  const remainder = input.coefficient % unit;
  let rounded = input.coefficient / unit;
  if (ceil && remainder > 0n) {
    rounded++;
  }
  if (!ceil && remainder < 0n) {
    rounded--;
  }
  return places < 0
    ? decimal(rounded * power10(-places))
    : decimal(rounded, places);
}

function floorOrCeil(
  value: Exclude<SqlValue, null>,
  ceil: boolean,
): SqlValue {
  if (isDecimal(value)) {
    const divisor = power10(value.scale);
    const remainder = value.coefficient % divisor;
    let adjustment = 0n;
    if (ceil && remainder > 0n) {
      adjustment = 1n;
    } else if (!ceil && remainder < 0n) {
      adjustment = -1n;
    }
    return decimal(value.coefficient / divisor + adjustment);
  }
  if (typeof value === 'bigint') {
    return value;
  }
  const result = (ceil ? Math.ceil : Math.floor)(floating(value));
  if (Number.isNaN(result)) {
    return 0n;
  }
  if (result >= signed64LimitNumber) {
    return maximumSigned64;
  }
  return result <= Number(minimumSigned64) ? minimumSigned64 : BigInt(result);
}

function pmodCall(args: readonly SqlType[]): ScalarCall {
  arity('pmod', args, 2);
  requireType('pmod', args, numeric, 'numeric');
  const leftType = requireValue(args[0], 'Missing first pmod type');
  const rightType = requireValue(args[1], 'Missing second pmod type');
  const type = arithmeticType('%', leftType, rightType);
  return strict(type, ([left, right]) => {
    const dividend = promoteValue(
      requireValue(left, 'Missing first pmod value'),
      type,
    );
    const divisor = promoteValue(
      requireValue(right, 'Missing second pmod value'),
      type,
    );
    const remainder = arithmetic('%', dividend, divisor, type);
    if (remainder === null || compare(remainder, 0) >= 0) {
      return remainder;
    }
    return compare(divisor, 0) >= 0
      ? arithmetic('+', remainder, divisor, type)
      : arithmetic('-', remainder, divisor, type);
  });
}

function tryDivideCall(args: readonly SqlType[]): ScalarCall {
  arity('try_divide', args, 2);
  requireType(
    'try_divide', args.slice(0, 1), numericOrInterval, 'numeric or interval',
  );
  requireType('try_divide', args.slice(1), numeric, 'numeric divisor');
  const leftType = requireValue(args[0], 'Missing dividend type');
  const inputRightType = requireValue(args[1], 'Missing divisor type');
  const rightType = inputRightType === 'string' ? 'double' : inputRightType;
  const type = arithmeticType('/', leftType, rightType);
  return strict(type, ([left, right]) => {
    const dividend = isIntervalType(leftType)
      ? requireValue(left, 'Missing dividend')
      : promoteValue(requireValue(left, 'Missing dividend'), type);
    const divisor = promoteValue(
      requireValue(right, 'Missing divisor'), rightType,
    );
    if (
      (isDecimal(divisor) && divisor.coefficient === 0n) ||
      divisor === 0 || divisor === 0n
    ) {
      return null;
    }
    return arithmetic('/', dividend, divisor, type);
  });
}

function floorCeilCall(
  name: string,
  args: readonly SqlType[],
): ScalarCall {
  arity(name, args, 1, 2);
  requireType(name, args.slice(0, 1), numeric, 'numeric');
  if (args.length === 2) {
    requireType(name, args.slice(1), integer, 'integer');
    return strict('decimal', ([value, scale]) => {
      const places = requireValue(scale, 'Missing rounding scale');
      const position = Number(castInteger(places, signed32Bits));
      return scaleFloorOrCeil(
        requireValue(value, 'Missing rounding operand'),
        name !== 'floor',
        position,
      );
    });
  }
  return strict(
    args[0] === 'decimal' ? 'decimal' : 'bigint',
    ([value]) =>
      floorOrCeil(
        requireValue(value, 'Missing rounding operand'),
        name !== 'floor',
      ),
  );
}

function dateAddCall(
  name: string,
  args: readonly SqlType[],
): ScalarCall {
  arity(name, args, 2);
  requireType(name, args.slice(0, 1), dates, 'date');
  requireType(name, args.slice(1), integer, 'integer');
  return strict('date', ([start, days]) => {
    const offset = requireValue(days, 'Missing number of days');
    const count = typeof offset === 'string'
      ? castInteger(offset, signed32Bits)
      : exactInteger(offset);
    const epochDay = BigInt(day(requireValue(start, 'Missing start date')));
    return date(
      Number(signedInteger(
        epochDay + (name === 'date_sub' ? -count : count),
        signed32Bits,
      )),
    );
  });
}

function addMonthsCall(args: readonly SqlType[]): ScalarCall {
  arity('add_months', args, 2);
  requireType('add_months', args.slice(0, 1), dates, 'date');
  requireType('add_months', args.slice(1), integer, 'integer months');
  return strict('date', ([start, months]) => {
    const count = castInteger(
      requireValue(months, 'Missing month count'),
      signed32Bits,
    );
    return addMonths(date(day(requireValue(start, 'Missing date'))), count);
  });
}

function dateDiffCall(
  name: string,
  args: readonly SqlType[],
): ScalarCall {
  arity(name, args, 2);
  requireType(name, args, dates, 'date');
  return strict(
    'integer',
    ([end, start]) =>
      day(requireValue(end, 'Missing end date')) -
      day(requireValue(start, 'Missing start date')),
  );
}

export function sparkScalar(
  name: string,
  args: readonly SqlType[],
  maxStringLength?: number,
  floatArguments?: readonly boolean[],
): ScalarCall | undefined {
  switch (name) {
    case 'pmod':
      return pmodCall(args);
    case 'try_divide':
      return tryDivideCall(args);
    case 'floor':
    case 'ceil':
    case 'ceiling':
      return floorCeilCall(name, args);
    case 'pow':
    case 'power':
      arity(name, args, 2);
      requireType(name, args, numeric, 'numeric');
      return strict('double', ([x, y]) =>
        Math.pow(
          floating(requireValue(x, 'Missing base')),
          floating(requireValue(y, 'Missing exponent')),
        ),
      );
    case 'date_add':
    case 'date_sub':
    case 'dateadd':
      return dateAddCall(name, args);
    case 'add_months':
      return addMonthsCall(args);
    case 'date_diff':
    case 'datediff':
      return dateDiffCall(name, args);
    default:
      return stringCall(name, args, maxStringLength, floatArguments) ??
        regexCall(name, args, maxStringLength, floatArguments);
  }
}
