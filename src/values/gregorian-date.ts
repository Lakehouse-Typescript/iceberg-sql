import { floorDivide } from '../shared/bigint.ts';
import { zeroPad } from '../shared/format.ts';

const daysPerGregorianCycle = 146_097n;
const daysFromUnixEpochToCivilEpoch = 719_468n;

export function isLeapYear(year: bigint): boolean {
  return year % 4n === 0n &&
    (year % 100n !== 0n || year % 400n === 0n);
}

export function daysInMonth(year: bigint, month: bigint): bigint {
  switch (month) {
    case 2n:
      return isLeapYear(year) ? 29n : 28n;
    case 4n:
    case 6n:
    case 9n:
    case 11n:
      return 30n;
    default:
      return 31n;
  }
}

export function civilDaysFromDate(
  year: bigint,
  month: bigint,
  day: bigint,
): bigint {
  const adjustedYear = year - (month <= 2n ? 1n : 0n);
  const era = floorDivide(adjustedYear, 400n);
  const yearOfEra = adjustedYear - era * 400n;
  const monthOfYear = month + (month > 2n ? -3n : 9n);
  const dayOfYear = (153n * monthOfYear + 2n) / 5n + day - 1n;
  const dayOfEra = yearOfEra * 365n + yearOfEra / 4n -
    yearOfEra / 100n + dayOfYear;
  return era * daysPerGregorianCycle + dayOfEra -
    daysFromUnixEpochToCivilEpoch;
}

export function civilDateFromDays(days: bigint): {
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

export function formatCivilYear(year: bigint): string {
  if (year >= 0n && year <= 9_999n) {
    return zeroPad(year, 4);
  }
  const magnitude = year < 0n ? -year : year;
  return (year < 0n ? '-' : '+') + zeroPad(magnitude, 6);
}
