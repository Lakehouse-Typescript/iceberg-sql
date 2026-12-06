import { invalidArgument } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import { timestampText } from './timestamp.ts';
import { floorDivide, floorRemainder } from '../shared/bigint.ts';
import { zeroPad } from '../shared/format.ts';
import {
  civilDateFromDays,
  civilDaysFromDate,
  daysInMonth,
  formatCivilYear,
  isLeapYear,
} from './gregorian-date.ts';
import type { SqlDate } from './values-core.ts';

function validCivilDate(year: bigint, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  return day <= Number(daysInMonth(year, BigInt(month)));
}

function civilDate(
  year: bigint,
  month: number,
  day: number,
  message = 'Invalid date parts',
): SqlDate {
  if (!validCivilDate(year, month, day)) {
    throw invalidArgument(message);
  }
  return safeDate(civilDaysFromDate(year, BigInt(month), BigInt(day)));
}

export function dateParts(value: SqlDate) {
  const { year, month, day } = civilDateFromDays(BigInt(value.day));
  return {
    year: Number(year),
    month: Number(month),
    day: Number(day),
  };
}

export function date(value: string | number): SqlDate {
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return { kind: 'date', day: value };
  }
  const match = typeof value === 'string'
    ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
    : null;
  if (!match) {
    throw invalidArgument(`Invalid date: ${value}`);
  }
  const year = BigInt(requireValue(match[1], 'Missing date year'));
  const month = Number(requireValue(match[2], 'Missing date month'));
  const day = Number(requireValue(match[3], 'Missing date day'));
  return civilDate(year, month, day, `Invalid date: ${value}`);
}

export function addMonths(value: SqlDate, months: number | bigint): SqlDate {
  const { year, month, day } = dateParts(value);
  const index = BigInt(year) * 12n + BigInt(month - 1) + BigInt(months);
  const shiftedYear = floorDivide(index, 12n);
  const shiftedMonth = Number(floorRemainder(index, 12n)) + 1;
  let shiftedDay = day;
  while (!validCivilDate(shiftedYear, shiftedMonth, shiftedDay)) {
    shiftedDay--;
  }
  return safeDate(civilDaysFromDate(
    shiftedYear,
    BigInt(shiftedMonth),
    BigInt(shiftedDay),
  ));
}

function safeDate(days: bigint): SqlDate {
  if (
    days > BigInt(Number.MAX_SAFE_INTEGER) ||
    days < BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    throw invalidArgument('Date is outside the supported range');
  }
  return date(Number(days));
}

export function makeDate(year: number, month: number, day: number): SqlDate {
  if (!Number.isSafeInteger(year) || !Number.isSafeInteger(month) ||
    !Number.isSafeInteger(day)) {
    throw invalidArgument('Invalid date parts');
  }
  return civilDate(BigInt(year), month, day);
}

export function lastDayOfMonth(value: SqlDate): SqlDate {
  const { year, month } = dateParts(value);
  const lastDay = daysInMonth(BigInt(year), BigInt(month));
  return safeDate(civilDaysFromDate(BigInt(year), BigInt(month), lastDay));
}

/** Monday = 1 through Sunday = 7, following the ISO date field convention. */
export function isoDayOfWeek(value: SqlDate): number {
  return Number(floorRemainder(BigInt(value.day) + 3n, 7n)) + 1;
}

/** Sunday = 1 through Saturday = 7, following Spark's date field convention. */
export function dayOfWeek(value: SqlDate): number {
  return isoDayOfWeek(value) % 7 + 1;
}

export function dayOfYear(value: SqlDate): number {
  const parts = dateParts(value);
  let result = parts.day;
  for (let month = 1; month < parts.month; month++) {
    result += Number(daysInMonth(BigInt(parts.year), BigInt(month)));
  }
  return result;
}

export function isoWeekOfYear(value: SqlDate): number {
  const parts = dateParts(value);
  const yearLength = isLeapYear(BigInt(parts.year)) ? 366n : 365n;
  const ordinal = dayOfYear(value);
  const januaryFourth = BigInt(value.day - ordinal + 4);
  const weekday = floorRemainder(januaryFourth + 3n, 7n);
  const firstWeek = januaryFourth - weekday;
  const current = BigInt(value.day);
  if (current < firstWeek) {
    const previousYear = parts.year - 1;
    const previousJanuaryFourth = januaryFourth -
      (isLeapYear(BigInt(previousYear)) ? 366n : 365n);
    const previousWeekday = floorRemainder(previousJanuaryFourth + 3n, 7n);
    const previousFirstWeek = previousJanuaryFourth - previousWeekday;
    return Number((current - previousFirstWeek) / 7n) + 1;
  }
  const nextJanuaryFourth = januaryFourth + yearLength;
  const nextWeekday = floorRemainder(nextJanuaryFourth + 3n, 7n);
  const nextFirstWeek = nextJanuaryFourth - nextWeekday;
  return current >= nextFirstWeek
    ? 1
    : Number((current - firstWeek) / 7n) + 1;
}

export function castDate(value: string): SqlDate {
  const input = value.trim();
  const match =
    /^([+-]?\d{4,7})(?:-(\d{1,2})(?:-(\d{1,2}))?)?([ T].*)?$/.exec(input);
  if (!match) {
    throw invalidArgument(`Invalid date: ${value}`);
  }
  if (match[4]) {
    timestampText(input);
  }
  const year = BigInt(requireValue(match[1], 'Missing date year'));
  const month = Number(match[2] ?? 1);
  const day = Number(match[3] ?? 1);
  return civilDate(year, month, day, `Invalid date: ${value}`);
}

export function formatDate(value: SqlDate): string {
  const { year, month, day } = dateParts(value);
  return [
    formatCivilYear(BigInt(year)),
    zeroPad(month, 2),
    zeroPad(day, 2),
  ].join('-');
}

export function dateYear(value: SqlDate): number {
  return dateParts(value).year;
}
