import { invalidArgument, SqlError } from '../shared/errors.ts';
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
    input += `T00:00:00${withTimeZone ? 'Z' : ''}`;
  } else if (
    withTimeZone &&
    !/(?:Z|[+-]\d{2}:\d{2}(?::\d{2})?)$/i.test(input)
  ) {
    input += 'Z';
  }
  return timestamp(input, withTimeZone);
}

export function formatTimestamp(value: SqlTimestamp): string {
  const fraction = remainder(value.epochNanoseconds, nanosecondsPerSecond);
  const seconds = value.epochNanoseconds - fraction;
  const time = new Date(Number(seconds / nanosecondsPerMillisecond))
    .toISOString()
    .replace(
      new RegExp(String.raw`\.\d{${millisecondPrecision}}Z$`),
      '',
    );
  const digits = fraction
    ? '.' + String(fraction)
        .padStart(maximumTimestampPrecision, '0')
        .replace(/0+$/, '')
    : '';
  return time + digits + (value.withTimeZone ? 'Z' : '');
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
  const utc = new Date(Number(timestampMillis(value)));
  return {
    year: utc.getUTCFullYear(),
    month: utc.getUTCMonth() + 1,
    day: utc.getUTCDate(),
    hour: utc.getUTCHours(),
    minute: utc.getUTCMinutes(),
    second: remainder(
      value.epochNanoseconds,
      BigInt(secondsPerMinute) * nanosecondsPerSecond,
    ),
  };
}

export function shiftMonths(nanoseconds: bigint, months: bigint): bigint {
  const wholeMillis =
    (nanoseconds - remainder(nanoseconds, nanosecondsPerMillisecond)) /
    nanosecondsPerMillisecond;
  const utc = new Date(Number(wholeMillis));
  const day = utc.getUTCDate();
  utc.setUTCMonth(utc.getUTCMonth() + Number(months) + 1, 0);
  utc.setUTCDate(Math.min(day, utc.getUTCDate()));
  const target = utc.getTime();
  if (!Number.isSafeInteger(target)) {
    throw new SqlError(
      'NUMERIC_OUT_OF_RANGE',
      'Calendar arithmetic result is outside the supported date range',
    );
  }
  return (
    BigInt(target) * nanosecondsPerMillisecond +
    remainder(nanoseconds, nanosecondsPerMillisecond)
  );
}
