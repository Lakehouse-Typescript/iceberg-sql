import { invalidArgument } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import {
  maximumTimestampPrecision,
  maximumHourOfDay,
  maximumMinuteOrSecond,
  millisecondPrecision,
  millisecondsPerDay,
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
  readonly formatZone?: true | undefined;
}

export const nanosPerDay = nanosecondsPerDay;

function hasFormatZoneMarker(
  zone: string | undefined,
  offsetSeconds: string,
): boolean {
  return zone !== undefined && zone.toUpperCase() !== 'Z' &&
    offsetSeconds === '00';
}

function timestampValue(
  epochNanoseconds: bigint,
  withTimeZone: boolean,
  formatZone = false,
): SqlTimestamp {
  return {
    kind: 'timestamp',
    epochNanoseconds,
    withTimeZone,
    ...(formatZone && { formatZone: true }),
  };
}

const timestampPattern = new RegExp(
  String.raw`^(\d{4}|[+-]\d{6})-(\d{1,2})-(\d{1,2})[T ]` +
    String.raw`(\d{1,2}):(\d{1,2})` +
    String.raw`(?::(\d{1,2})(?:\.(\d{1,${maximumTimestampPrecision}}))?)?` +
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
    return timestampValue(value, withTimeZone ?? false);
  }
  const match = timestampPattern.exec(value);
  if (!match) {
    throw invalidArgument(`Invalid timestamp: ${value}`);
  }
  const year = requireValue(match[1], 'Missing timestamp year');
  const month = requireValue(match[2], 'Missing timestamp month');
  const day = requireValue(match[3], 'Missing timestamp day');
  const hours = requireValue(match[4], 'Missing timestamp hour');
  const minutes = requireValue(match[5], 'Missing timestamp minute');
  const [
    , , , , , ,
    seconds = '00',
    fraction = '',
    zone,
    sign,
    zoneHour = '00',
    zoneMinute = '00',
    zoneSecond = '00',
  ] = match;
  const zoned = zone !== undefined;
  const offsetSeconds =
    Number(zoneHour) * secondsPerHour +
    Number(zoneMinute) * secondsPerMinute +
    Number(zoneSecond);
  const time = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}` +
    `T${hours.padStart(2, '0')}:${minutes.padStart(2, '0')}:` +
    seconds.padStart(2, '0');
  const milliseconds = Date.parse(time + 'Z');
  const isoMilliseconds = `.${'0'.repeat(millisecondPrecision)}Z`;
  if (
    !Number.isSafeInteger(milliseconds) ||
    new Date(milliseconds).toISOString() !== time + isoMilliseconds ||
    zoned !== (withTimeZone ?? zoned) ||
    Number(zoneHour) > maximumHourOfDay ||
    Number(zoneMinute) > maximumMinuteOrSecond ||
    Number(zoneSecond) > maximumMinuteOrSecond ||
    offsetSeconds > 18 * secondsPerHour
  ) {
    throw invalidArgument(`Invalid timestamp: ${value}`);
  }
  const offset = BigInt(offsetSeconds);
  const nanos =
    BigInt(milliseconds) * nanosecondsPerMillisecond +
    BigInt(fraction.padEnd(maximumTimestampPrecision, '0'));
  return timestampValue(
    nanos + (sign === '-' ? offset : -offset) * nanosecondsPerSecond,
    zoned,
    hasFormatZoneMarker(zone, zoneSecond),
  );
}

export function timestampText(
  value: string,
  withTimeZone = false,
): SqlTimestamp {
  let input = value.trim();
  const namedZone = /[ \t]+([A-Za-z][A-Za-z0-9_+./:-]*)$/.exec(input);
  if (namedZone) {
    const local = input.slice(0, namedZone.index);
    if (!/[T ]\d{1,2}:\d{1,2}/.test(local)) {
      throw invalidArgument(`Invalid timestamp: ${value}`);
    }
    try {
      const zone = requireValue(namedZone[1], 'Missing timestamp zone');
      const offset = prefixedZoneOffset(zone) ?? zoneOffset(local, zone);
      input = withTimeZone ? local + offset : local;
    } catch {
      throw invalidArgument(`Invalid timestamp: ${value}`);
    }
  }
  if (/^(?:\d{4}|[+-]\d{6})-\d{1,2}-\d{1,2}$/.test(input)) {
    input += 'T00:00:00';
  }
  const explicitZone = /(?:Z|[+-]\d{2}:\d{2}(?::\d{2})?)$/i;
  if (!withTimeZone && explicitZone.test(input)) {
    input = input.replace(explicitZone, '');
  }
  if (withTimeZone && !explicitZone.test(input)) {
    input += 'Z';
  }
  const zonedInput = explicitZone.test(input);
  return timestamp(input, zonedInput);
}

function prefixedZoneOffset(zone: string): string | undefined {
  const match = /^(?:UTC|GMT|UT)([+-])(\d{1,2})(?::?(\d{2}))?(?::?(\d{2}))?$/i
    .exec(zone);
  if (!match) {
    return;
  }
  const hours = Number(match[2]);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  if (
    hours > 18 || minutes > maximumMinuteOrSecond ||
    seconds > maximumMinuteOrSecond ||
    (hours === 18 && (minutes !== 0 || seconds !== 0))
  ) {
    throw invalidArgument(`Invalid timestamp zone: ${zone}`);
  }
  return `${match[1]}${String(hours).padStart(2, '0')}:` +
    `${String(minutes).padStart(2, '0')}` +
    (seconds ? `:${String(seconds).padStart(2, '0')}` : '');
}

function zoneOffsetAt(epochMilliseconds: number, zone: string): number {
  const formatter = new Intl.DateTimeFormat('en-US-u-ca-iso8601-nu-latn', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const values = Object.fromEntries(
    formatter.formatToParts(new Date(epochMilliseconds))
      .map(({ type, value }) => [type, value]),
  );
  const local = new Date(0);
  local.setUTCFullYear(
    Number(values.year), Number(values.month) - 1, Number(values.day),
  );
  local.setUTCHours(
    Number(values.hour), Number(values.minute), Number(values.second), 0,
  );
  return local.getTime() - Math.floor(epochMilliseconds / 1_000) * 1_000;
}

function zoneOffset(localText: string, zone: string): string {
  const local = timestamp(localText).epochNanoseconds;
  const localMilliseconds = Number(
    floorDivide(local, nanosecondsPerSecond) * 1_000n,
  );
  const offsets = new Set(
    [-2, -1, 0, 1, 2].map((days) =>
      zoneOffsetAt(localMilliseconds + days * millisecondsPerDay, zone),
    ),
  );
  const candidates = [...offsets].map((offset) => ({
    offset,
    instant: localMilliseconds - offset,
    actualOffset: zoneOffsetAt(localMilliseconds - offset, zone),
  }));
  const valid = candidates.filter(({ offset, actualOffset }) =>
    offset === actualOffset
  );
  // Ambiguous wall times use the earlier instant; gaps use the old offset.
  const earlier = valid.length
    ? Math.min(...valid.map(({ instant }) => instant))
    : requireValue(
      candidates.find(({ actualOffset, offset }) => actualOffset > offset),
      'Missing daylight saving gap offset',
    ).instant;
  const offset = localMilliseconds - earlier;
  const seconds = Math.trunc(offset / 1_000);
  const magnitude = Math.abs(seconds);
  const hours = Math.floor(magnitude / secondsPerHour);
  const minutes = Math.floor(magnitude / secondsPerMinute) % 60;
  const remainderSeconds = magnitude % secondsPerMinute;
  return `${seconds < 0 ? '-' : '+'}${String(hours).padStart(2, '0')}:` +
    `${String(minutes).padStart(2, '0')}` +
    (remainderSeconds
      ? `:${String(remainderSeconds).padStart(2, '0')}`
      : '');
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
  return date + 'T' + time + digits + (value.formatZone ? 'Z' : '');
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
