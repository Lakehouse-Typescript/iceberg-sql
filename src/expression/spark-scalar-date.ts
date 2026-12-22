import { invalidArgument, SqlError } from '../shared/errors.ts';
import {
  arity,
  dateTimeInputTypes,
  integerArgumentTypes,
  requireType,
  strict,
  stringArgumentTypes,
} from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';
import { requireValue } from '../shared/require-value.ts';
import { cast } from './expression-cast.ts';
import {
  timestampDay,
  timestampParts,
  timestampText,
  truncateTimestamp,
} from '../values/timestamp.ts';
import type { SqlTimestamp } from '../values/timestamp.ts';
import { makeCalendarInterval } from '../values/interval.ts';
import {
  maximumDecimalPrecision,
  signed32Bits,
  signed64Bits,
  microsecondPrecision,
  microsecondsPerHour,
  microsecondsPerMinute,
} from '../values/constants.ts';
import {
  addMonths,
  castDate,
  castInteger,
  date,
  decimal,
  decimalAtScale,
  exactInteger,
  isDate,
  isDecimal,
  isTimestamp,
  dateParts,
  signedInteger,
  sqlString,
} from '../values/values.ts';
import {
  dayOfYear,
  dayOfWeek,
  isoDayOfWeek,
  isoWeekOfYear,
  lastDayOfMonth,
  makeDate,
} from '../values/values-date.ts';
import {
  formatSparkDateTime,
  parseSparkDate,
  parseSparkTimestamp,
} from './spark-datetime-format.ts';
import {
  sparkIntegerTypes,
  sparkNumericTypes,
} from './spark-scalar-types.ts';
import type { SqlType, SqlValue } from '../values/values.ts';

function isZonedTimestamp(type: SqlType): boolean {
  return type === 'timestamptz';
}

type DatePartName =
  | 'year'
  | 'month'
  | 'day'
  | 'dayofmonth'
  | 'quarter'
  | 'hour'
  | 'dayofyear'
  | 'weekofyear'
  | 'dayofweek'
  | 'weekday';

export function day(value: Exclude<SqlValue, null>): number {
  if (isDate(value)) {
    return value.day;
  }
  if (isTimestamp(value)) {
    return timestampDay(value);
  }
  return castDate(sqlString(value)).day;
}

export function dateValue(
  value: Exclude<SqlValue, null>,
): ReturnType<typeof date> {
  if (isDate(value)) {
    return value;
  }
  if (isTimestamp(value)) {
    return date(timestampDay(value));
  }
  return castDate(sqlString(value));
}

function datePartCall(
  name: DatePartName,
  args: readonly SqlType[],
): ScalarCall {
  arity(name, args, 1);
  requireType(name, args, dateTimeInputTypes, 'date or timestamp');
  return strict('integer', ([value]) => {
    const input = requireValue(value, `Missing ${name} argument`);
    const date = dateValue(input);
    const parts = dateParts(date);
    switch (name) {
      case 'year': return parts.year;
      case 'month': return parts.month;
      case 'day':
      case 'dayofmonth': return parts.day;
      case 'quarter': return Math.floor((parts.month - 1) / 3) + 1;
      case 'dayofyear': return dayOfYear(date);
      case 'weekofyear': return isoWeekOfYear(date);
      case 'dayofweek':
        return dayOfWeek(date);
      case 'weekday': return isoDayOfWeek(date) - 1;
      case 'hour': {
        if (isTimestamp(input)) {
          return timestampParts(input).hour;
        }
        if (typeof input === 'string') {
          return timestampParts(
            timestampText(input, isZonedTimestamp(args[0] ?? 'unknown')),
          ).hour;
        }
        return 0;
      }
    }
  });
}

function dateFormatCall(args: readonly SqlType[]): ScalarCall {
  arity('date_format', args, 2);
  requireType(
    'date_format', args.slice(0, 1), dateTimeInputTypes, 'date or timestamp',
  );
  requireType(
    'date_format',
    args.slice(1),
    stringArgumentTypes,
    'string pattern',
  );
  return strict('string', ([value, pattern]) => {
    if (typeof pattern !== 'string') {
      throw invalidArgument('DATE_FORMAT expects a string pattern');
    }
    const input = requireValue(value, 'Missing date_format value');
    const inputText = typeof input === 'string' ? input : undefined;
    let timestampInput: SqlTimestamp | undefined;
    if (isTimestamp(input)) {
      timestampInput = input;
    } else if (inputText && /[T ]\d{1,2}:\d{1,2}/.test(inputText)) {
      timestampInput = truncateTimestamp(
        timestampText(inputText, isZonedTimestamp(args[0] ?? 'unknown')),
        microsecondPrecision,
      );
    }
    return formatSparkDateTime(
      timestampInput ?? dateValue(input),
      pattern,
    );
  });
}

function toDateCall(args: readonly SqlType[]): ScalarCall {
  arity('to_date', args, 1, 2);
  requireType(
    'to_date', args.slice(0, 1), dateTimeInputTypes, 'date or timestamp',
  );
  requireType(
    'to_date',
    args.slice(1),
    stringArgumentTypes,
    'string pattern',
  );
  return strict('date', ([value, pattern]) => {
    const input = requireValue(value, 'Missing to_date value');
    if (pattern === undefined) {
      return dateValue(input);
    }
    if (typeof pattern !== 'string') {
      throw invalidArgument('TO_DATE expects a string pattern');
    }
    return parseSparkDate(sqlString(input), pattern);
  });
}

function toTimestampCall(args: readonly SqlType[]): ScalarCall {
  arity('to_timestamp', args, 1, 2);
  requireType(
    'to_timestamp', args.slice(0, 1), dateTimeInputTypes, 'date or timestamp',
  );
  requireType(
    'to_timestamp', args.slice(1), stringArgumentTypes, 'string pattern',
  );
  return strict('timestamp', ([value, pattern]) => {
    const input = requireValue(value, 'Missing to_timestamp value');
    if (pattern === undefined) {
      if (typeof input === 'string') {
        const zoned = cast({ name: 'timestamptz' }, input, 'string');
        return cast({ name: 'timestamp' }, zoned, 'timestamptz');
      }
      return cast({ name: 'timestamp' }, input, args[0]);
    }
    if (typeof pattern !== 'string') {
      throw invalidArgument('TO_TIMESTAMP expects a string pattern');
    }
    return parseSparkTimestamp(sqlString(input), pattern);
  });
}

function lastDayCall(args: readonly SqlType[]): ScalarCall {
  arity('last_day', args, 1);
  requireType('last_day', args, dateTimeInputTypes, 'date');
  return strict('date', ([value]) =>
    lastDayOfMonth(dateValue(requireValue(value, 'Missing date'))),
  );
}

function makeDateCall(args: readonly SqlType[]): ScalarCall {
  arity('make_date', args, 3);
  requireType('make_date', args, sparkIntegerTypes, 'integer date parts');
  return strict('date', ([year, month, date]) =>
    makeDate(
        Number(castInteger(requireValue(year, 'Missing year'), signed32Bits)),
        Number(castInteger(requireValue(month, 'Missing month'), signed32Bits)),
        Number(castInteger(requireValue(date, 'Missing day'), signed32Bits)),
    ),
  );
}

function makeIntervalCall(args: readonly SqlType[]): ScalarCall {
  arity('make_interval', args, 0, 7);
  requireType(
    'make_interval', args.slice(0, 6), integerArgumentTypes, 'integer',
  );
  requireType(
    'make_interval', args.slice(6), sparkNumericTypes, 'numeric seconds',
  );
  return strict('calendar_interval', (values) => {
    const integerPart = (index: number) =>
      index < values.length
        ? exactInteger(
          requireValue(values[index], 'Missing interval component'),
        )
        : 0n;
    let seconds = 0n;
    if (values[6] !== undefined) {
      const raw = values[6];
      if (typeof raw === 'number' && !Number.isFinite(raw)) {
        throw new SqlError(
          'NUMERIC_OUT_OF_RANGE',
          'MAKE_INTERVAL seconds are out of range',
        );
      }
      const secondsDecimal = isDecimal(raw)
        ? raw
        : decimal(String(raw));
      seconds = signedInteger(
        decimalAtScale(
          secondsDecimal,
          maximumDecimalPrecision,
          6,
          true,
        ).coefficient,
        signed64Bits,
      );
    }
    return makeCalendarInterval(
      integerPart(0) * 12n + integerPart(1),
      integerPart(2) * 7n + integerPart(3),
      integerPart(4) * microsecondsPerHour +
        integerPart(5) * microsecondsPerMinute + seconds,
    );
  });
}

function monthsBetweenCall(args: readonly SqlType[]): ScalarCall {
  arity('months_between', args, 2, 3);
  requireType(
    'months_between', args.slice(0, 2), dateTimeInputTypes, 'date or timestamp',
  );
  requireType(
    'months_between',
    args.slice(2),
    new Set(['boolean', 'unknown']),
    'boolean round_off',
  );
  return strict('double', ([left, right, roundOff = true]) => {
    const first = requireValue(left, 'Missing first date');
    const second = requireValue(right, 'Missing second date');
    const firstDate = dateValue(first);
    const secondDate = dateValue(second);
    const firstParts = dateParts(firstDate);
    const secondParts = dateParts(secondDate);
    const monthDifference = (firstParts.year - secondParts.year) * 12 +
      firstParts.month - secondParts.month;
    const sameMonthDay = firstParts.day === secondParts.day;
    const sameEndOfMonth = lastDayOfMonth(firstDate).day === firstDate.day &&
      lastDayOfMonth(secondDate).day === secondDate.day;
    let result = monthDifference;
    if (!sameMonthDay && !sameEndOfMonth) {
      const timeSeconds = (value: Exclude<SqlValue, null>) => {
        if (!isTimestamp(value) && typeof value !== 'string') {return 0;}
        const parts = timestampParts(
          isTimestamp(value)
            ? value
            : timestampText(
              value,
              isZonedTimestamp(args[0] ?? 'unknown') ||
                isZonedTimestamp(args[1] ?? 'unknown'),
            ),
        );
        return parts.hour * 3_600 +
          parts.minute * 60 +
          Number(parts.second) / 1e9;
      };
      const remainder =
        (firstParts.day - secondParts.day) * 86_400 +
        timeSeconds(first) - timeSeconds(second);
      result += remainder / (31 * 86_400);
    }
    return roundOff === false
      ? result
      : Math.floor(result * 1e8 + 0.5) / 1e8;
  });
}

function nextDayCall(args: readonly SqlType[]): ScalarCall {
  arity('next_day', args, 2);
  requireType('next_day', args.slice(0, 1), dateTimeInputTypes, 'date');
  requireType(
    'next_day', args.slice(1), stringArgumentTypes, 'weekday string',
  );
  const weekdays: Readonly<Record<string, number>> = {
    SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6,
  };
  return strict('date', ([value, weekday]) => {
    const target = typeof weekday === 'string'
      ? weekdays[weekday.slice(0, 2).toUpperCase()]
      : undefined;
    if (target === undefined) {return null;}
    const input = dateValue(requireValue(value, 'Missing date'));
    const current = dayOfWeek(input) - 1;
    const distance = (target - current + 7) % 7 || 7;
    return date(input.day + distance);
  });
}

function dateAddCall(
  name: string,
  args: readonly SqlType[],
): ScalarCall {
  arity(name, args, 2);
  requireType(name, args.slice(0, 1), dateTimeInputTypes, 'date');
  requireType(name, args.slice(1), sparkIntegerTypes, 'integer');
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
  requireType('add_months', args.slice(0, 1), dateTimeInputTypes, 'date');
  requireType(
    'add_months', args.slice(1), sparkIntegerTypes, 'integer months',
  );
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
  requireType(name, args, dateTimeInputTypes, 'date');
  return strict(
    'integer',
    ([end, start]) =>
      day(requireValue(end, 'Missing end date')) -
      day(requireValue(start, 'Missing start date')),
  );
}


export function sparkDateScalar(
  name: string,
  args: readonly SqlType[],
): ScalarCall | undefined {
  switch (name) {
    case 'make_interval':
      return makeIntervalCall(args);
    case 'date_add':
    case 'date_sub':
    case 'dateadd':
      return dateAddCall(name, args);
    case 'add_months':
      return addMonthsCall(args);
    case 'date_diff':
    case 'datediff':
      return dateDiffCall(name, args);
    case 'year':
    case 'month':
    case 'day':
    case 'dayofmonth':
    case 'quarter':
    case 'hour':
    case 'dayofyear':
    case 'weekofyear':
    case 'dayofweek':
    case 'weekday':
      return datePartCall(name, args);
    case 'date_format':
      return dateFormatCall(args);
    case 'to_date':
      return toDateCall(args);
    case 'to_timestamp':
      return toTimestampCall(args);
    case 'last_day':
      return lastDayCall(args);
    case 'make_date':
      return makeDateCall(args);
    case 'months_between':
      return monthsBetweenCall(args);
    case 'next_day':
      return nextDayCall(args);
    default:
      return undefined;
  }
}
