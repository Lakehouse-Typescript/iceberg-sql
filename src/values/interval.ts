import { invalidArgument, SqlError } from '../shared/errors.ts';
import { zeroPad } from '../shared/format.ts';
import { requireValue } from '../shared/require-value.ts';
import { fixedWidthClockFieldDigits } from '../shared/numeric-constants.ts';
import {
  daysPerWeek,
  hoursPerDayBigInt,
  microsecondPrecision,
  microsecondsPerMicrosecond,
  microsecondsPerDay,
  microsecondsPerHour,
  microsecondsPerMillisecond,
  microsecondsPerMinute,
  microsecondsPerSecond,
  minutesPerHourBigInt,
  monthsPerYear,
  secondsPerMinuteBigInt,
  signed32Limit,
  signed64Limit,
} from './constants.ts';
export type IntervalField =
  | 'year'
  | 'month'
  | 'day'
  | 'hour'
  | 'minute'
  | 'second';

const intervalFields: readonly IntervalField[] = [
  'year',
  'month',
  'day',
  'hour',
  'minute',
  'second',
];

const qualifiers = {
  'interval year': ['year', 'year'],
  'interval year to month': ['year', 'month'],
  'interval month': ['month', 'month'],
  'interval day': ['day', 'day'],
  'interval day to hour': ['day', 'hour'],
  'interval day to minute': ['day', 'minute'],
  'interval day to second': ['day', 'second'],
  'interval hour': ['hour', 'hour'],
  'interval hour to minute': ['hour', 'minute'],
  'interval hour to second': ['hour', 'second'],
  'interval minute': ['minute', 'minute'],
  'interval minute to second': ['minute', 'second'],
  'interval second': ['second', 'second'],
} satisfies Record<string, readonly [IntervalField, IntervalField]>;

export type SqlIntervalType = keyof typeof qualifiers;

export interface SqlStandardInterval {
  readonly kind: 'interval';
  readonly type: SqlIntervalType;
  readonly value: bigint;
}

export interface SqlCalendarInterval {
  readonly kind: 'interval';
  readonly type: 'calendar_interval';
  readonly months: bigint;
  readonly days: bigint;
  readonly microseconds: bigint;
}

export type SqlInterval = SqlStandardInterval | SqlCalendarInterval;
export type SqlIntervalSqlType = SqlIntervalType | 'calendar_interval';

export const microsPerDay = microsecondsPerDay;
const units = {
  year: monthsPerYear,
  month: 1n,
  week: daysPerWeek * microsPerDay,
  day: microsPerDay,
  hour: microsecondsPerHour,
  minute: microsecondsPerMinute,
  second: microsecondsPerSecond,
  millisecond: microsecondsPerMillisecond,
  microsecond: microsecondsPerMicrosecond,
};
type IntervalUnit = keyof typeof units;

const minorLimits: Partial<Record<IntervalField, bigint>> = {
  month: monthsPerYear,
  hour: hoursPerDayBigInt,
  minute: minutesPerHourBigInt,
  second: secondsPerMinuteBigInt,
};
const fieldIndex = (field: IntervalField): number =>
  intervalFields.indexOf(field);

export function isIntervalType(type: string): type is SqlIntervalType {
  return Object.hasOwn(qualifiers, type);
}

export function isIntervalSqlType(type: string): type is SqlIntervalSqlType {
  return type === 'calendar_interval' || isIntervalType(type);
}

export function isCalendarInterval(
  value: SqlInterval,
): value is SqlCalendarInterval {
  return value.type === 'calendar_interval';
}

export function requireStandardInterval(
  value: SqlInterval,
  message: string,
): SqlStandardInterval {
  if (isCalendarInterval(value)) {
    throw invalidArgument(message);
  }
  return value;
}

export function toCalendarInterval(value: SqlInterval): SqlCalendarInterval {
  if (isCalendarInterval(value)) {
    return value;
  }
  return makeCalendarInterval(
    calendarInterval(value.type) ? value.value : 0n,
    0n,
    calendarInterval(value.type) ? 0n : value.value,
  );
}

export function intervalUnit(word: string): IntervalUnit | undefined {
  const singular = word.replace(/s$/, '');
  return isIntervalUnit(singular) ? singular : undefined;
}

function isIntervalUnit(unit: string): unit is IntervalUnit {
  return Object.hasOwn(units, unit);
}

export function intervalType(start: string, end = start): SqlIntervalType {
  const type = `interval ${start}${start === end ? '' : ` to ${end}`}`;
  if (!isIntervalType(type)) {
    throw invalidArgument(`Invalid interval qualifier: ${type.toUpperCase()}`);
  }
  return type;
}

export function calendarInterval(type: SqlIntervalType): boolean {
  return fieldIndex(qualifiers[type][0]) < fieldIndex('day');
}

export function commonIntervalType(
  left: SqlIntervalType,
  right: SqlIntervalType,
): SqlIntervalType | undefined;
export function commonIntervalType(
  left: SqlIntervalSqlType,
  right: SqlIntervalSqlType,
): SqlIntervalSqlType | undefined;
export function commonIntervalType(
  left: SqlIntervalSqlType,
  right: SqlIntervalSqlType,
): SqlIntervalSqlType | undefined {
  if (left === 'calendar_interval' || right === 'calendar_interval') {
    return 'calendar_interval';
  }
  if (calendarInterval(left) !== calendarInterval(right)) {
    return;
  }
  const [leftStart, leftEnd] = qualifiers[left];
  const [rightStart, rightEnd] = qualifiers[right];
  const start =
    fieldIndex(leftStart) < fieldIndex(rightStart) ? leftStart : rightStart;
  const end = fieldIndex(leftEnd) > fieldIndex(rightEnd) ? leftEnd : rightEnd;
  return intervalType(start, end);
}

function quantum(type: SqlIntervalType): bigint {
  const end = qualifiers[type][1];
  return end === 'second' ? 1n : units[end];
}

export function intervalEndUnit(type: SqlIntervalType): bigint {
  return units[qualifiers[type][1]];
}

function checked(
  value: bigint,
  type: SqlIntervalType,
): SqlStandardInterval {
  const limit = calendarInterval(type) ? signed32Limit : signed64Limit;
  if (value < -limit || value >= limit) {
    throw new SqlError(
      'NUMERIC_OUT_OF_RANGE',
      `Interval exceeds the range of ${type.toUpperCase()}`,
    );
  }
  return { kind: 'interval', type, value };
}

export function convertInterval(
  value: SqlStandardInterval,
  type: SqlIntervalType,
): SqlStandardInterval {
  if (value.type === type) {
    return value;
  }
  if (calendarInterval(value.type) !== calendarInterval(type)) {
    throw invalidArgument(`Cannot cast ${value.type} to ${type}`);
  }
  const step = quantum(type);
  return checked((value.value / step) * step, type);
}

export function interval(
  value: bigint | string,
  type: SqlIntervalType,
): SqlStandardInterval {
  if (!isIntervalType(type)) {
    throw invalidArgument(`Invalid interval qualifier: ${type}`);
  }
  if (typeof value === 'string') {
    return qualifiedInterval(value, type);
  }
  return checked(value, type);
}

export function makeCalendarInterval(
  months: bigint,
  days: bigint,
  microseconds: bigint,
): SqlCalendarInterval {
  return {
    kind: 'interval',
    type: 'calendar_interval',
    months: checkedComponent(months, signed32Limit, 'months'),
    days: checkedComponent(days, signed32Limit, 'days'),
    microseconds: checkedComponent(
      microseconds, signed64Limit, 'microseconds',
    ),
  };
}

function checkedComponent(
  value: bigint,
  limit: bigint,
  name: string,
): bigint {
  if (value < -limit || value >= limit) {
    throw new SqlError(
      'NUMERIC_OUT_OF_RANGE',
      `Calendar interval ${name} exceeds its supported range`,
    );
  }
  return value;
}

function signedText(value: string): { sign: bigint; magnitude: string } {
  const text = value.trim();
  const sign = text.startsWith('-') ? -1n : 1n;
  return { sign, magnitude: /^[+-]/.test(text) ? text.slice(1) : text };
}

function numericField(
  input: string,
  unit: IntervalUnit,
  limit?: bigint,
): bigint {
  const fractional = unit === 'second';
  const match = (fractional ? /^(\d*)(?:\.(\d+))?$/ : /^(\d+)$/).exec(input);
  if (!match || (!match[1] && !match[2])) {
    throw invalidArgument(`Invalid ${unit} interval field: ${input}`);
  }
  const whole = BigInt(match[1] || '0');
  if (limit !== undefined && whole >= limit) {
    throw invalidArgument(`Interval ${unit} field must be below ${limit}`);
  }
  const part = match[2]
    ? BigInt(
        match[2]
          .slice(0, microsecondPrecision)
          .padEnd(microsecondPrecision, '0'),
      )
    : 0n;
  return whole * units[unit] + part;
}

export function qualifiedInterval(
  value: string,
  type: SqlIntervalType,
  sign = 1n,
): SqlStandardInterval {
  const wrapped = /^interval\s*'([^']*)'\s+(.+)$/i.exec(value.trim());
  if (wrapped) {
    const [, literal = '', qualifier = ''] = wrapped;
    const normalized = qualifier.trim().toLowerCase().replace(/\s+/g, ' ');
    const target = `interval ${normalized}`;
    if (!isIntervalType(target)) {
      throw invalidArgument(`Invalid interval qualifier: ${target}`);
    }
    return convertInterval(qualifiedInterval(literal, target, sign), type);
  }
  const signed = signedText(value);
  const [start, end] = qualifiers[type];
  const fields = intervalFields.slice(fieldIndex(start), fieldIndex(end) + 1);
  const separator = start === 'year' ? '-' : /[\s:]+/;
  const parts =
    start === end ? [signed.magnitude] : signed.magnitude.split(separator);
  const layout =
    start === 'day' && start !== end
      ? /^\d+\s+\d+(?::\d+)*(?:\.\d+)?$/
      : /^\d+(?::\d+)+(?:\.\d+)?$/;
  if (
    parts.length !== fields.length ||
    (!calendarInterval(type) &&
      start !== end &&
      !layout.test(signed.magnitude))
  ) {
    throw invalidArgument(`Invalid ${type.toUpperCase()} literal: ${value}`);
  }
  const magnitude = fields.reduce(
    (total, field, index) =>
      total +
      numericField(
        requireValue(parts[index], 'Missing interval field value'),
        field,
        index ? minorLimits[field] : undefined,
      ),
    0n,
  );
  return checked(sign * signed.sign * magnitude, type);
}

export interface IntervalPart {
  readonly value: string;
  readonly sign: bigint;
  readonly unit: IntervalUnit;
}

export function multiUnitInterval(
  parts: readonly IntervalPart[],
): SqlStandardInterval {
  let type: SqlIntervalType | undefined;
  let total = 0n;
  for (const { value, sign, unit } of parts) {
    const field = intervalFieldForUnit(unit);
    const component = intervalType(field);
    type = type ? commonIntervalType(type, component) : component;
    if (!type) {
      throw invalidArgument(
        'Cannot mix year-month and day-time interval units',
      );
    }
    const signed = signedText(value);
    total += sign * signed.sign * numericField(signed.magnitude, unit);
  }
  if (!type) {
    throw invalidArgument('Expected an interval value and unit');
  }
  return checked(total, type);
}

function intervalFieldForUnit(unit: IntervalUnit): IntervalField {
  switch (unit) {
    case 'week':
      return 'day';
    case 'millisecond':
    case 'microsecond':
      return 'second';
    default:
      return unit;
  }
}

export function intervalText(
  value: string,
  sign: bigint,
): SqlStandardInterval {
  const parts: IntervalPart[] = [];
  const input = value.trim();
  const pattern = /\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*([a-z]+)/iy;
  while (pattern.lastIndex < input.length) {
    const match = pattern.exec(input);
    const [, part, name] = match ?? [];
    const unit = name && intervalUnit(name.toLowerCase());
    if (!part || !unit) {
      throw invalidArgument(`Invalid interval literal: ${value}`);
    }
    parts.push({ value: part, unit, sign });
  }
  return multiUnitInterval(parts);
}

export function formatInterval(value: SqlInterval): string {
  if (isCalendarInterval(value)) {
    return `INTERVAL '${value.months} MONTHS ${value.days} DAYS ` +
      `${value.microseconds} MICROSECONDS'`;
  }
  const { type } = value;
  const { value: total } = value;
  const [start, end] = qualifiers[type];
  const sign = total < 0n ? '-' : '';
  let rest = total < 0n ? -total : total;
  const fields = intervalFields.slice(fieldIndex(start), fieldIndex(end) + 1);
  const parts = fields.map((field) => {
    const whole = rest / units[field];
    rest %= units[field];
    const digits =
      field === 'hour' || field === 'minute' || field === 'second'
        ? zeroPad(whole, fixedWidthClockFieldDigits)
        : String(whole);
    return field === 'second' && rest
      ? `${digits}.${zeroPad(rest, microsecondPrecision)
          .replace(/0+$/, '')}`
      : digits;
  });
  let display = requireValue(parts[0], 'Missing formatted interval part');
  if (start !== end) {
    if (start === 'day') {
      display += ' ' + parts.slice(1).join(':');
    } else {
      display = parts.join(start === 'year' ? '-' : ':');
    }
  }
  return `INTERVAL '${sign}${display}' ${type
    .slice('interval '.length)
    .toUpperCase()}`;
}

export function intervalField(
  value: SqlInterval,
  field: IntervalField,
): bigint {
  if (isCalendarInterval(value)) {
    switch (field) {
      case 'year': return value.months / monthsPerYear;
      case 'month': return value.months % monthsPerYear;
      case 'day': return value.days;
      case 'hour': return value.microseconds / microsecondsPerHour;
      case 'minute':
        return (
          value.microseconds / microsecondsPerMinute % minutesPerHourBigInt
        );
      case 'second':
        return value.microseconds %
          (secondsPerMinuteBigInt * microsecondsPerSecond);
    }
  }
  const calendar = calendarInterval(value.type);
  if (calendar !== (field === 'year' || field === 'month')) {
    throw invalidArgument(`Cannot extract ${field} from ${value.type}`);
  }
  const unit = field === 'second' ? 1n : units[field];
  const limit = minorLimits[field];
  const whole = value.value / unit;
  return limit
    ? whole % (field === 'second' ? limit * units.second : limit)
    : whole;
}
