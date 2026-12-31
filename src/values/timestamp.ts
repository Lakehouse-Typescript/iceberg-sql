import { invalidArgument } from '../shared/errors.ts';
import { floorDivide, floorRemainder } from '../shared/bigint.ts';
import { zeroPad } from '../shared/format.ts';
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
import {
  civilDateFromDays,
  civilDaysFromDate,
  daysInMonth,
  formatCivilYear,
} from './gregorian-date.ts';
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
    String.raw`(?<zone>Z|[+-](?:\d{1,2}(?::\d{2}){0,2}|\d{4}|\d{6}))?$`,
  'i',
);

const namedZonePattern = /[ \t]+([A-Za-z][A-Za-z0-9_+./:-]*)$/;

// Match the complete timestamp so the day of a date is never an offset.
export function hasTimestampZone(value: string): boolean {
  const input = value.trim();
  return namedZonePattern.test(input) ||
    timestampPattern.exec(input)?.groups?.zone !== undefined;
}

export function timestamp(
  value: string | bigint,
  withTimeZone?: boolean,
): SqlTimestamp {
  if (typeof value === 'bigint') {
    return timestampValue(value, withTimeZone ?? false);
  }
  const result = parseTimestamp(value);
  if (withTimeZone !== undefined && result.withTimeZone !== withTimeZone) {
    throw invalidArgument(`Invalid timestamp: ${value}`);
  }
  return result;
}

function parseTimestamp(value: string, castZone?: boolean): SqlTimestamp {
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
  ] = match;
  const zoned = castZone ?? (zone !== undefined);
  const fields = zone?.slice(1) ?? '';
  const [zoneHour, zoneMinute = '00', zoneSecond = '00'] = fields.includes(':')
    ? fields.split(':')
    : [fields.slice(0, 2), fields.slice(2, 4) || '00', fields.slice(4) || '00'];
  const offsetSeconds =
    Number(zoneHour) * secondsPerHour +
    Number(zoneMinute) * secondsPerMinute +
    Number(zoneSecond);
  const time = `${year}-${zeroPad(month, 2)}-${zeroPad(day, 2)}` +
    `T${zeroPad(hours, 2)}:${zeroPad(minutes, 2)}:${zeroPad(seconds, 2)}`;
  const milliseconds = Date.parse(time + 'Z');
  const isoMilliseconds = `.${'0'.repeat(millisecondPrecision)}Z`;
  if (
    !Number.isSafeInteger(milliseconds) ||
    new Date(milliseconds).toISOString() !== time + isoMilliseconds ||
    Number(zoneHour) > maximumHourOfDay ||
    Number(zoneMinute) > maximumMinuteOrSecond ||
    Number(zoneSecond) > maximumMinuteOrSecond ||
    offsetSeconds > 18 * secondsPerHour
  ) {
    throw invalidArgument(`Invalid timestamp: ${value}`);
  }
  // NTZ validates the offset but keeps the local calendar fields.
  const offset = zoned ? BigInt(offsetSeconds) : 0n;
  const nanos =
    BigInt(milliseconds) * nanosecondsPerMillisecond +
    BigInt(fraction.padEnd(maximumTimestampPrecision, '0'));
  return timestampValue(
    nanos + (zone?.startsWith('-') ? offset : -offset) * nanosecondsPerSecond,
    zoned,
    zoned && hasFormatZoneMarker(zone, zoneSecond),
  );
}

export function timestampText(
  value: string,
  withTimeZone = false,
): SqlTimestamp {
  let input = value.trim();
  const namedZone = namedZonePattern.exec(input);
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
  return parseTimestamp(input, withTimeZone);
}

export function truncateTimestamp(
  value: SqlTimestamp,
  precision: number,
): SqlTimestamp {
  if (
    !Number.isInteger(precision) ||
    precision < 0 ||
    precision > maximumTimestampPrecision
  ) {
    throw invalidArgument(
      `Timestamp precision must be between 0 and ${maximumTimestampPrecision}`,
    );
  }
  const step = 10n ** BigInt(maximumTimestampPrecision - precision);
  const epochNanoseconds = floorDivide(value.epochNanoseconds, step) * step;
  return epochNanoseconds === value.epochNanoseconds
    ? value
    : { ...value, epochNanoseconds };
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
  return `${match[1]}${zeroPad(hours, 2)}:${zeroPad(minutes, 2)}` +
    (seconds ? `:${zeroPad(seconds, 2)}` : '');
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
  return `${seconds < 0 ? '-' : '+'}${zeroPad(hours, 2)}:` +
    `${zeroPad(minutes, 2)}` +
    (remainderSeconds
      ? `:${zeroPad(remainderSeconds, 2)}`
      : '');
}

function timestampPartsBigInt(value: SqlTimestamp) {
  const epochDay = floorDivide(value.epochNanoseconds, nanosecondsPerDay);
  const nanosecondsInDay = value.epochNanoseconds -
    epochDay * nanosecondsPerDay;
  const wholeSeconds = nanosecondsInDay / nanosecondsPerSecond;
  const { year, month, day } = civilDateFromDays(epochDay);
  return {
    year,
    month,
    day,
    hour: wholeSeconds / BigInt(secondsPerHour),
    minute: wholeSeconds / BigInt(secondsPerMinute) % 60n,
    second: floorRemainder(
      nanosecondsInDay,
      BigInt(secondsPerMinute) * nanosecondsPerSecond,
    ),
  };
}

export function formatTimestamp(value: SqlTimestamp): string {
  const { year, month, day, hour, minute, second } =
    timestampPartsBigInt(value);
  const fraction = second % nanosecondsPerSecond;
  const time = [
    zeroPad(hour, 2),
    zeroPad(minute, 2),
    zeroPad(second / nanosecondsPerSecond, 2),
  ].join(':');
  const digits = fraction === 0n
    ? ''
    : '.' + zeroPad(fraction, maximumTimestampPrecision)
        .replace(/0+$/u, '');
  const date = [
    formatCivilYear(year),
    zeroPad(month, 2),
    zeroPad(day, 2),
  ].join('-');
  return date + 'T' + time + digits + (value.formatZone ? 'Z' : '');
}

export function timestampMillis(value: SqlTimestamp): bigint {
  return floorDivide(value.epochNanoseconds, nanosecondsPerMillisecond);
}

export function timestampDay(value: SqlTimestamp): number {
  return Number(floorDivide(value.epochNanoseconds, nanosPerDay));
}

export function timestampParts(value: SqlTimestamp) {
  const { year, month, day, hour, minute, second } =
    timestampPartsBigInt(value);
  return {
    year: Number(year),
    month: Number(month),
    day: Number(day),
    hour: Number(hour),
    minute: Number(minute),
    second,
  };
}

export function shiftMonths(nanoseconds: bigint, months: bigint): bigint {
  const epochDay = floorDivide(nanoseconds, nanosPerDay);
  const nanosecondsInDay = nanoseconds - epochDay * nanosPerDay;
  const current = civilDateFromDays(epochDay);
  const monthIndex = current.year * 12n + current.month - 1n + months;
  const targetYear = floorDivide(monthIndex, 12n);
  const targetMonth = monthIndex - targetYear * 12n + 1n;
  const targetMonthLength = daysInMonth(targetYear, targetMonth);
  const targetDay = current.day < targetMonthLength
    ? current.day
    : targetMonthLength;
  const targetEpochDay = civilDaysFromDate(
    targetYear,
    targetMonth,
    targetDay,
  );
  return targetEpochDay * nanosPerDay + nanosecondsInDay;
}
