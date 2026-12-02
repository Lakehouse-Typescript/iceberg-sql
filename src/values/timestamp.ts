import { invalidArgument } from '../shared/errors.ts';
import {
  maximumTimestampPrecision,
  maximumHourOfDay,
  maximumMinuteOrSecond,
  millisecondPrecision,
  nanosecondsPerDay,
  nanosecondsPerMillisecond,
  nanosecondsPerSecond,
  secondsPerHour,
  secondsPerMinute,
} from './constants.ts';
export interface SqlTimestamp {
  readonly kind: 'timestamp';
  readonly epochNanoseconds: bigint;
  readonly withTimeZone: boolean;
}

export const nanosPerDay = nanosecondsPerDay;

const timestampPattern = new RegExp(
  String.raw`^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})` +
    String.raw`(?::(\d{2})(?:\.(\d{1,${maximumTimestampPrecision}}))?)?` +
    String.raw`(Z|([+-])(\d{2}):(\d{2})(?::(\d{2}))?)?$`,
  'i',
);

function remainder(value: bigint, divisor: bigint): bigint {
  return ((value % divisor) + divisor) % divisor;
}

const daysPerGregorianCycle = 146_097n;
const daysFromUnixEpochToCivilEpoch = 719_468n;

function floorDivide(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  return value % divisor < 0n ? quotient - 1n : quotient;
}

function timestampDateFromDays(days: bigint): {
  year: bigint;
  month: bigint;
  day: bigint;
} {
  const civilDays = days + daysFromUnixEpochToCivilEpoch;
  const era = floorDivide(civilDays, daysPerGregorianCycle);
  const dayOfEra = civilDays - era * daysPerGregorianCycle;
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
  return { year, month, day };
}

function timestampDaysFromDate(
  year: bigint,
  month: bigint,
  day: bigint,
): bigint {
  const adjustedYear = year - (month <= 2n ? 1n : 0n);
  const era = floorDivide(adjustedYear, 400n);
  const yearOfEra = adjustedYear - era * 400n;
  const monthPrime = month + (month > 2n ? -3n : 9n);
  const dayOfYear = (153n * monthPrime + 2n) / 5n + day - 1n;
  const dayOfEra = yearOfEra * 365n + yearOfEra / 4n -
    yearOfEra / 100n + dayOfYear;
  return era * daysPerGregorianCycle + dayOfEra -
    daysFromUnixEpochToCivilEpoch;
}

function daysInTimestampMonth(year: bigint, month: bigint): bigint {
  switch (month) {
    case 2n:
      return year % 4n === 0n &&
          (year % 100n !== 0n || year % 400n === 0n)
        ? 29n
        : 28n;
    case 4n:
    case 6n:
    case 9n:
    case 11n:
      return 30n;
    default:
      return 31n;
  }
}

function formatTimestampYear(year: bigint): string {
  if (year >= 0n && year <= 9_999n) {
    return year.toString().padStart(4, '0');
  }
  const magnitude = year < 0n ? -year : year;
  return (year < 0n ? '-' : '+') + magnitude.toString().padStart(6, '0');
}

export function timestamp(
  value: string | bigint,
  withTimeZone?: boolean,
): SqlTimestamp {
  if (typeof value === 'bigint') {
    return {
      kind: 'timestamp',
      epochNanoseconds: value,
      withTimeZone: withTimeZone ?? false,
    };
  }
  const match = timestampPattern.exec(value);
  if (!match) {
    throw invalidArgument(`Invalid timestamp: ${value}`);
  }
  const [
    ,
    year,
    month,
    day,
    hours,
    minutes,
    seconds = '00',
    fraction = '',
    zone,
    sign,
    zoneHour = '00',
    zoneMinute = '00',
    zoneSecond = '00',
  ] = match;
  const zoned = zone !== undefined;
  const time = `${year}-${month}-${day}T${hours}:${minutes}:${seconds}`;
  const milliseconds = Date.parse(time + 'Z');
  const isoMilliseconds = `.${'0'.repeat(millisecondPrecision)}Z`;
  if (
    !Number.isSafeInteger(milliseconds) ||
    new Date(milliseconds).toISOString() !== time + isoMilliseconds ||
    zoned !== (withTimeZone ?? zoned) ||
    Number(zoneHour) > maximumHourOfDay ||
    Number(zoneMinute) > maximumMinuteOrSecond ||
    Number(zoneSecond) > maximumMinuteOrSecond
  ) {
    throw invalidArgument(`Invalid timestamp: ${value}`);
  }
  const offset = BigInt(
    Number(zoneHour) * secondsPerHour +
      Number(zoneMinute) * secondsPerMinute +
      Number(zoneSecond),
  );
  const nanos =
    BigInt(milliseconds) * nanosecondsPerMillisecond +
    BigInt(fraction.padEnd(maximumTimestampPrecision, '0'));
  return timestamp(
    nanos + (sign === '-' ? offset : -offset) * nanosecondsPerSecond,
    zoned,
  );
}

export function timestampText(
  value: string,
  withTimeZone = false,
): SqlTimestamp {
  let input = value.trim();
  if (/^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}$/.test(input)) {
    input += 'T00:00:00';
  }
  const explicitZone = /(?:Z|[+-]\d{2}:\d{2}(?::\d{2})?)$/i;
  if (withTimeZone && !explicitZone.test(input)) {
    input += 'Z';
  }
  const zonedInput = explicitZone.test(input);
  const parsed = timestamp(input, zonedInput);
  return withTimeZone || !zonedInput
    ? parsed
    : timestamp(parsed.epochNanoseconds, false);
}

export function formatTimestamp(value: SqlTimestamp): string {
  const epochDay = floorDivide(value.epochNanoseconds, nanosecondsPerDay);
  const nanosecondsInDay = value.epochNanoseconds -
    epochDay * nanosecondsPerDay;
  const wholeSeconds = nanosecondsInDay / nanosecondsPerSecond;
  const fraction = nanosecondsInDay % nanosecondsPerSecond;
  const hour = wholeSeconds / BigInt(secondsPerHour);
  const minute = wholeSeconds / BigInt(secondsPerMinute) % 60n;
  const second = wholeSeconds % BigInt(secondsPerMinute);
  const { year, month, day } = timestampDateFromDays(epochDay);
  const time = [
    hour.toString().padStart(2, '0'),
    minute.toString().padStart(2, '0'),
    second.toString().padStart(2, '0'),
  ].join(':');
  const digits = fraction === 0n
    ? ''
    : '.' + fraction.toString()
        .padStart(maximumTimestampPrecision, '0')
        .replace(/0+$/u, '');
  const date = [
    formatTimestampYear(year),
    month.toString().padStart(2, '0'),
    day.toString().padStart(2, '0'),
  ].join('-');
  return date + 'T' + time + digits + (value.withTimeZone ? 'Z' : '');
}

export function timestampMillis(value: SqlTimestamp): bigint {
  const nanos = value.epochNanoseconds;
  return (
    (nanos - remainder(nanos, nanosecondsPerMillisecond)) /
    nanosecondsPerMillisecond
  );
}

export function timestampDay(value: SqlTimestamp): number {
  const nanos = value.epochNanoseconds;
  return Number((nanos - remainder(nanos, nanosPerDay)) / nanosPerDay);
}

export function timestampParts(value: SqlTimestamp) {
  const epochDay = floorDivide(value.epochNanoseconds, nanosPerDay);
  const nanosecondsInDay = value.epochNanoseconds - epochDay * nanosPerDay;
  const wholeSeconds = nanosecondsInDay / nanosecondsPerSecond;
  const { year, month, day } = timestampDateFromDays(epochDay);
  return {
    year: Number(year),
    month: Number(month),
    day: Number(day),
    hour: Number(wholeSeconds / BigInt(secondsPerHour)),
    minute: Number(wholeSeconds / BigInt(secondsPerMinute) % 60n),
    second: remainder(
      nanosecondsInDay,
      BigInt(secondsPerMinute) * nanosecondsPerSecond,
    ),
  };
}

export function shiftMonths(nanoseconds: bigint, months: bigint): bigint {
  const epochDay = floorDivide(nanoseconds, nanosPerDay);
  const nanosecondsInDay = nanoseconds - epochDay * nanosPerDay;
  const current = timestampDateFromDays(epochDay);
  const monthIndex = current.year * 12n + current.month - 1n + months;
  const targetYear = floorDivide(monthIndex, 12n);
  const targetMonth = monthIndex - targetYear * 12n + 1n;
  const targetDay = current.day < daysInTimestampMonth(
    targetYear,
    targetMonth,
  )
    ? current.day
    : daysInTimestampMonth(targetYear, targetMonth);
  const targetEpochDay = timestampDaysFromDate(
    targetYear,
    targetMonth,
    targetDay,
  );
  return targetEpochDay * nanosPerDay + nanosecondsInDay;
}
