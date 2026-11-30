/** Numeric limits and temporal units shared by SQL value implementations. */
export const signed32Bits = 32;
export const signed64Bits = 64;

export const minimumSigned32 = -(2 ** 31);
export const maximumSigned32 = 2 ** 31 - 1;
export const minimumSigned32BigInt = -(1n << 31n);
export const maximumSigned32BigInt = (1n << 31n) - 1n;
export const signed32Limit = 1n << 31n;
export const minimumSigned64 = -(1n << 63n);
export const maximumSigned64 = (1n << 63n) - 1n;
export const signed64Limit = 1n << 63n;
export const signed64LimitNumber = 2 ** 63;

export const maximumDecimalPrecision = 38;
export const maximumCompactDecimalPrecision = 15;
export const defaultDecimalPrecision = 10;
export const fallbackDecimalScale = 18;
export const maximumDecimalExponent = 10_000;
export const maximumTimestampPrecision = 9;
export const isoDateLength = 10;
export const microsecondPrecision = 6;
export const millisecondPrecision = 3;
export const maximumHourOfDay = 23;
export const maximumMinuteOrSecond = 59;

export const secondsPerMinute = 60;
export const minutesPerHour = 60;
export const hoursPerDay = 24;
export const secondsPerHour = secondsPerMinute * minutesPerHour;
export const secondsPerDay = hoursPerDay * secondsPerHour;

export const millisecondsPerSecond = 1_000;
export const millisecondsPerDay = secondsPerDay * millisecondsPerSecond;
export const millisecondsPerDayBigInt = BigInt(millisecondsPerDay);
export const microsecondsPerMillisecond = 1_000n;
export const microsecondsPerMicrosecond = 1n;
export const microsecondsPerSecond =
  BigInt(millisecondsPerSecond) * microsecondsPerMillisecond;
export const secondsPerMinuteBigInt = BigInt(secondsPerMinute);
export const minutesPerHourBigInt = BigInt(minutesPerHour);
export const hoursPerDayBigInt = BigInt(hoursPerDay);
export const microsecondsPerMinute =
  secondsPerMinuteBigInt * microsecondsPerSecond;
export const microsecondsPerHour =
  minutesPerHourBigInt * microsecondsPerMinute;
export const microsecondsPerDay =
  hoursPerDayBigInt * microsecondsPerHour;
export const nanosecondsPerMicrosecond = 1_000n;
export const nanosecondsPerMillisecond =
  microsecondsPerMillisecond * nanosecondsPerMicrosecond;
export const nanosecondsPerSecond =
  microsecondsPerSecond * nanosecondsPerMicrosecond;
export const nanosecondsPerMinute =
  secondsPerMinuteBigInt * nanosecondsPerSecond;
export const nanosecondsPerHour =
  minutesPerHourBigInt * nanosecondsPerMinute;
export const nanosecondsPerDay =
  hoursPerDayBigInt * nanosecondsPerHour;
export const secondsPerHourBigInt =
  secondsPerMinuteBigInt * minutesPerHourBigInt;
export const daysPerWeek = 7n;
export const monthsPerYear = 12n;
