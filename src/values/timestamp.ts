import { invalidArgument, SqlError } from '../shared/errors.ts';
export interface SqlTimestamp {
  readonly kind: 'timestamp';
  readonly epochNanoseconds: bigint;
  readonly withTimeZone: boolean;
}

const nanosPerSecond = 1_000_000_000n;
const nanosPerMillisecond = 1_000_000n;
export const nanosPerDay = 86_400n * nanosPerSecond;

const timestampPattern = new RegExp(
  String.raw`^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})` +
    String.raw`(?::(\d{2})(?:\.(\d{1,9}))?)?` +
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
  if (
    !Number.isSafeInteger(milliseconds) ||
    new Date(milliseconds).toISOString() !== time + '.000Z' ||
    zoned !== (withTimeZone ?? zoned) ||
    Number(zoneHour) > 23 ||
    Number(zoneMinute) > 59 ||
    Number(zoneSecond) > 59
  ) {
    throw invalidArgument(`Invalid timestamp: ${value}`);
  }
  const offset = BigInt(
    Number(zoneHour) * 3600 + Number(zoneMinute) * 60 + Number(zoneSecond),
  );
  const nanos =
    BigInt(milliseconds) * nanosPerMillisecond +
    BigInt(fraction.padEnd(9, '0'));
  return timestamp(
    nanos + (sign === '-' ? offset : -offset) * nanosPerSecond,
    zoned,
  );
}

export function formatTimestamp(value: SqlTimestamp): string {
  const fraction = remainder(value.epochNanoseconds, nanosPerSecond);
  const seconds = value.epochNanoseconds - fraction;
  const time = new Date(Number(seconds / nanosPerMillisecond))
    .toISOString()
    .slice(0, -5);
  const digits = fraction
    ? '.' + String(fraction).padStart(9, '0').replace(/0+$/, '')
    : '';
  return time + digits + (value.withTimeZone ? 'Z' : '');
}

export function timestampMillis(value: SqlTimestamp): bigint {
  const nanos = value.epochNanoseconds;
  return (
    (nanos - remainder(nanos, nanosPerMillisecond)) / nanosPerMillisecond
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
    second: remainder(value.epochNanoseconds, 60n * nanosPerSecond),
  };
}

export function shiftMonths(nanoseconds: bigint, months: bigint): bigint {
  const wholeMillis =
    (nanoseconds - remainder(nanoseconds, nanosPerMillisecond)) /
    nanosPerMillisecond;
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
    BigInt(target) * nanosPerMillisecond +
    remainder(nanoseconds, nanosPerMillisecond)
  );
}
