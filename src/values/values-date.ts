import { invalidArgument } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import { timestampText } from './timestamp.ts';
import type { SqlDate } from './values-core.ts';

const daysPerGregorianCycle = 146_097n;
const daysFromUnixEpochToCivilEpoch = 719_468n;

function floorDivide(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  return value % divisor < 0n ? quotient - 1n : quotient;
}

function daysFromCivil(year: bigint, month: number, day: number): bigint {
  const monthValue = BigInt(month);
  const adjustedYear = year - (month <= 2 ? 1n : 0n);
  const era = floorDivide(adjustedYear, 400n);
  const yearOfEra = adjustedYear - era * 400n;
  const monthOfYear = monthValue + (month > 2 ? -3n : 9n);
  const dayOfYear = (153n * monthOfYear + 2n) / 5n + BigInt(day) - 1n;
  const dayOfEra =
    yearOfEra * 365n +
    yearOfEra / 4n -
    yearOfEra / 100n +
    dayOfYear;
  return era * daysPerGregorianCycle + dayOfEra -
    daysFromUnixEpochToCivilEpoch;
}

function validCivilDate(year: bigint, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const leap = year % 4n === 0n &&
    (year % 100n !== 0n || year % 400n === 0n);
  const monthLength = [
    31, leap ? 29 : 28, 31, 30, 31, 30,
    31, 31, 30, 31, 30, 31,
  ][month - 1];
  return day <= requireValue(monthLength, 'Missing days in month');
}

export function dateParts(value: SqlDate) {
  const days = BigInt(value.day) + daysFromUnixEpochToCivilEpoch;
  const era = floorDivide(days, daysPerGregorianCycle);
  const dayOfEra = days - era * daysPerGregorianCycle;
  const yearOfEra = (
    dayOfEra -
    dayOfEra / 1_460n +
    dayOfEra / 36_524n -
    dayOfEra / 146_096n
  ) / 365n;
  let year = yearOfEra + era * 400n;
  const dayOfYear = dayOfEra - (
    365n * yearOfEra + yearOfEra / 4n - yearOfEra / 100n
  );
  const monthPrime = (5n * dayOfYear + 2n) / 153n;
  const day = dayOfYear - (153n * monthPrime + 2n) / 5n + 1n;
  const month = monthPrime + (monthPrime < 10n ? 3n : -9n);
  year += month <= 2n ? 1n : 0n;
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
  if (!validCivilDate(year, month, day)) {
    throw invalidArgument(`Invalid date: ${value}`);
  }
  return { kind: 'date', day: Number(daysFromCivil(year, month, day)) };
}

export function addMonths(value: SqlDate, months: number | bigint): SqlDate {
  const { year, month, day } = dateParts(value);
  const index = BigInt(year) * 12n + BigInt(month - 1) + BigInt(months);
  const shiftedYear = index < 0n && index % 12n !== 0n
    ? index / 12n - 1n
    : index / 12n;
  const shiftedMonth = Number(((index % 12n) + 12n) % 12n) + 1;
  let shiftedDay = day;
  while (!validCivilDate(shiftedYear, shiftedMonth, shiftedDay)) {
    shiftedDay--;
  }
  const shifted = daysFromCivil(shiftedYear, shiftedMonth, shiftedDay);
  if (
    shifted > BigInt(Number.MAX_SAFE_INTEGER) ||
    shifted < BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    throw invalidArgument('Date is outside the supported range');
  }
  return date(Number(shifted));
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
    !Number.isSafeInteger(day) || !validCivilDate(BigInt(year), month, day)) {
    throw invalidArgument('Invalid date parts');
  }
  return safeDate(daysFromCivil(BigInt(year), month, day));
}

export function lastDayOfMonth(value: SqlDate): SqlDate {
  const { year, month } = dateParts(value);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const lastDay = requireValue(days[month - 1], 'Missing days in month');
  return safeDate(daysFromCivil(BigInt(year), month, lastDay));
}

/** Monday = 1 through Sunday = 7, following the ISO date field convention. */
export function isoDayOfWeek(value: SqlDate): number {
  return Number(((BigInt(value.day) + 3n) % 7n + 7n) % 7n) + 1;
}

export function dayOfYear(value: SqlDate): number {
  const parts = dateParts(value);
  let result = parts.day;
  for (let month = 1; month < parts.month; month++) {
    const leap = parts.year % 4 === 0 &&
      (parts.year % 100 !== 0 || parts.year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    result += requireValue(days[month - 1], 'Missing days in month');
  }
  return result;
}

export function isoWeekOfYear(value: SqlDate): number {
  const parts = dateParts(value);
  const leap = parts.year % 4 === 0 &&
    (parts.year % 100 !== 0 || parts.year % 400 === 0);
  const yearLength = leap ? 366 : 365;
  const ordinal = dayOfYear(value);
  const januaryFourth = BigInt(value.day - ordinal + 4);
  const weekday = ((januaryFourth + 3n) % 7n + 7n) % 7n;
  const firstWeek = januaryFourth - weekday;
  const current = BigInt(value.day);
  if (current < firstWeek) {
    const previousYear = parts.year - 1;
    const previousLeap = previousYear % 4 === 0 &&
      previousYear % 100 !== 0;
    const previousJanuaryFourth = januaryFourth -
      BigInt(previousLeap ? 366 : 365);
    const previousWeekday =
      ((previousJanuaryFourth + 3n) % 7n + 7n) % 7n;
    const previousFirstWeek = previousJanuaryFourth - previousWeekday;
    return Number((current - previousFirstWeek) / 7n) + 1;
  }
  const nextJanuaryFourth = januaryFourth + BigInt(yearLength);
  const nextWeekday = ((nextJanuaryFourth + 3n) % 7n + 7n) % 7n;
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
  if (!validCivilDate(year, month, day)) {
    throw invalidArgument(`Invalid date: ${value}`);
  }
  const days = daysFromCivil(year, month, day);
  return date(Number(days));
}

export function formatDate(value: SqlDate): string {
  const { year, month, day } = dateParts(value);
  const yearText = year >= 0 && year <= 9_999
    ? String(year).padStart(4, '0')
    : `${year < 0 ? '-' : '+'}${String(Math.abs(year)).padStart(6, '0')}`;
  return `${yearText}-${String(month).padStart(2, '0')}-${String(day)
    .padStart(2, '0')}`;
}

export function dateYear(value: SqlDate): number {
  return dateParts(value).year;
}
