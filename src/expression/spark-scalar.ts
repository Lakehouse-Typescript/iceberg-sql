import { SqlError } from '../shared/errors.ts';
import { arity, requireType, strict } from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';
import { requireValue } from '../shared/require-value.ts';
import { timestampDay } from '../values/timestamp.ts';
import {
  maximumDecimalPrecision, maximumSigned64, minimumSigned64, signed32Bits,
  signed64LimitNumber,
} from '../values/constants.ts';
import {
  castDate,
  castInteger,
  date,
  decimal,
  exactInteger,
  isDate,
  isDecimal,
  isTimestamp,
  power10,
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
const dates = new Set<SqlType>([
  'date',
  'timestamp',
  'timestamptz',
  'string',
  'unknown',
]);
const integer = new Set<SqlType>(['integer', 'string', 'unknown']);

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

export function sparkScalar(
  name: string,
  args: readonly SqlType[],
  maxStringLength?: number,
  floatArguments?: readonly boolean[],
): ScalarCall | undefined {
  switch (name) {
    case 'floor':
    case 'ceil':
    case 'ceiling':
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
      arity(name, args, 2);
      requireType(name, args.slice(0, 1), dates, 'date');
      requireType(name, args.slice(1), integer, 'integer');
      return strict('date', ([start, days]) => {
        const offset = requireValue(days, 'Missing number of days');
        const count =
          typeof offset === 'string'
            ? castInteger(offset, signed32Bits)
            : exactInteger(offset);
        const epochDay = BigInt(
          day(requireValue(start, 'Missing start date')),
        );
        return date(
          Number(
            signedInteger(
              epochDay + (name === 'date_sub' ? -count : count),
              signed32Bits,
            ),
          ),
        );
      });
    case 'date_diff':
    case 'datediff':
      arity(name, args, 2);
      requireType(name, args, dates, 'date');
      return strict(
        'integer',
        ([end, start]) =>
          day(requireValue(end, 'Missing end date')) -
          day(requireValue(start, 'Missing start date')),
      );
    default:
      return stringCall(name, args, maxStringLength, floatArguments) ??
        regexCall(name, args, maxStringLength);
  }
}
