import { invalidArgument } from '../shared/errors.ts';
import { zeroPad } from '../shared/format.ts';
import { escapeRegExp } from '../shared/regexp.ts';
import { requireValue } from '../shared/require-value.ts';
import {
  date,
  dateParts,
  dayOfYear,
  isoDayOfWeek,
  makeDate,
} from '../values/values-date.ts';
import { isLeapYear } from '../values/gregorian-date.ts';
import type { SqlDate } from '../values/values-core.ts';
import {
  nanosPerDay, timestamp, timestampDay, timestampParts,
} from '../values/timestamp.ts';
import type { SqlTimestamp } from '../values/timestamp.ts';

type PatternPart = { token: string; width: number } | { literal: string };

const monthNames = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const dayNames = [
  'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday',
  'Sunday',
];
const weekdays = new Map<string, number>();
for (const [index, name] of dayNames.entries()) {
  const day = name.toLowerCase();
  weekdays.set(day, index + 1);
  weekdays.set(day.slice(0, 3), index + 1);
  weekdays.set(day.slice(0, 2), index + 1);
}
const utcOffsets = {
  X: ['Z', 'Z', 'Z', 'Z', 'Z'],
  x: ['+00', '+0000', '+00:00', '+0000', '+00:00'],
  Z: ['+0000', '+0000', '+0000', 'GMT', 'Z'],
};
const maximumWidths: Readonly<Record<string, number>> = {
  y: 6, M: 4, d: 2, D: 3, E: 4, H: 2, h: 2, m: 2, s: 2, S: 9, a: 1,
  X: 5, x: 5, Z: 5,
};
const maximumDateParsingPatternLength = 256;

function monthName(month: number): string {
  return requireValue(monthNames[month - 1], 'Missing month name');
}

function dayName(day: number): string {
  return requireValue(dayNames[day], 'Missing day name');
}

export function parseSparkWeekday(value: string): number {
  const day = weekdays.get(value.toLowerCase());
  if (day === undefined) {
    throw invalidArgument(`Invalid day of week: ${value}`);
  }
  return day;
}

function parts(pattern: string): PatternPart[] {
  const result: PatternPart[] = [];
  for (let index = 0; index < pattern.length;) {
    const character = requireValue(pattern[index], 'Missing pattern character');
    if (character === "'") {
      index++;
      if (pattern[index] === "'") {
        result.push({ literal: "'" });
        index++;
        continue;
      }
      let literal = '';
      let closed = false;
      while (index < pattern.length) {
        const current = pattern[index++];
        if (current !== "'") {
          literal += current;
        } else if (pattern[index] === "'") {
          literal += "'";
          index++;
        } else {
          closed = true;
          break;
        }
      }
      if (!closed) {
        throw invalidArgument('Unclosed quote in datetime pattern');
      }
      result.push({ literal });
      continue;
    }
    if (/[A-Za-z]/.test(character)) {
      let end = index + 1;
      while (pattern[end] === character) {
        end++;
      }
      const width = end - index;
      if (width > (maximumWidths[character] ?? 0)) {
        throw invalidArgument(`Unsupported datetime pattern: ${pattern}`);
      }
      result.push({ token: character, width });
      index = end;
      continue;
    }
    result.push({ literal: character });
    index++;
  }
  return result;
}

function readDateParts(value: SqlDate | SqlTimestamp) {
  return value.kind === 'date'
    ? { ...dateParts(value), hour: 0, minute: 0, second: 0n }
    : timestampParts(value);
}

export function formatSparkDateTime(
  value: SqlDate | SqlTimestamp,
  pattern: string,
): string {
  const fields = readDateParts(value);
  const epochDay = value.kind === 'date' ? value.day : timestampDay(value);
  const date: SqlDate = value.kind === 'date'
    ? value
    : { kind: 'date', day: epochDay };
  const weekday = isoDayOfWeek(date) - 1;
  return parts(pattern).map((part) => {
    if ('literal' in part) {
      return part.literal;
    }
    const { token, width } = part;
    switch (token) {
      case 'y':
        return width === 2 ? zeroPad(fields.year % 100, 2) :
          zeroPad(fields.year, width);
      case 'M':
        if (width >= 4) {
          return monthName(fields.month);
        }
        if (width === 3) {
          return monthName(fields.month).slice(0, 3);
        }
        return zeroPad(fields.month, width);
      case 'd': return zeroPad(fields.day, width);
      case 'D': {
        return zeroPad(dayOfYear(date), width);
      }
      case 'E':
        return width >= 4
          ? dayName(weekday)
          : dayName(weekday).slice(0, 3);
      case 'H': return zeroPad(fields.hour, width);
      case 'h': return zeroPad((fields.hour + 11) % 12 + 1, width);
      case 'm': return zeroPad(fields.minute, width);
      case 's': return zeroPad(Number(fields.second / 1_000_000_000n), width);
      case 'S': {
        const fraction = zeroPad(fields.second % 1_000_000_000n, 9);
        return fraction.slice(0, width);
      }
      case 'a': return fields.hour < 12 ? 'AM' : 'PM';
      case 'X':
      case 'x':
      case 'Z':
        return requireValue(utcOffsets[token][width - 1], 'Missing UTC format');
      default:
        throw invalidArgument(
          `Unsupported datetime pattern: ${token.repeat(width)}`,
        );
    }
  }).join('');
}

function extendedDatePattern(
  token: string, width: number, fields: Set<string>,
): string | undefined {
  if (['X', 'x', 'Z'].includes(token)) {
    if ([...fields].some((field) => ['X', 'x', 'Z'].includes(field))) {
      throw invalidArgument('Duplicate timezone field in pattern');
    }
    fields.add(token);
    if (token === 'Z' && width === 4) {
      return '(GMT(?:[+-]\\d{2}:\\d{2}(?::\\d{2})?)?)';
    }
    const offsets: Record<number, string> = {
      1: '[+-]\\d{2}(?:\\d{2})?',
      2: '[+-]\\d{4}',
      3: '[+-]\\d{2}:\\d{2}',
      4: '[+-]\\d{4}(?:\\d{2})?',
      5: '[+-]\\d{2}:\\d{2}(?::\\d{2})?',
    };
    const offset = token === 'Z' && width <= 3 ? offsets[2] : offsets[width];
    if (!offset) {
      throw invalidArgument(
        `Unsupported date parsing pattern: ${token.repeat(width)}`,
      );
    }
    const utc = token !== 'x' && (token !== 'Z' || width === 5);
    return '(' + (utc ? 'Z|' : '') + offset + ')';
  }
  const monthName = token === 'M' && (width === 3 || width === 4);
  const fraction = token === 'S' && width >= 1 && width <= 9;
  if (!monthName && !fraction) {
    return undefined;
  }
  if (fields.has(token)) {
    throw invalidArgument(`Duplicate date field in pattern: ${token}`);
  }
  fields.add(token);
  if (fraction) {
    return `(\\d{1,${width}})`;
  }
  const names = monthNames.map(
    (name) => width === 3 ? name.slice(0, 3) : name,
  );
  return '(' + names.join('|') + ')';
}

// A run such as yyyyMMdd reserves two digits each for the month and day.
// Two variable-width fields in one run would let the regex guess a split.
function checkNumericRuns(patternParts: readonly PatternPart[]): void {
  let variable = false;
  for (const part of patternParts) {
    if ('literal' in part || Object.hasOwn(utcOffsets, part.token) ||
      (part.token === 'M' && part.width >= 3)) {
      variable = false;
      continue;
    }
    const fixed = part.token === 'D'
      ? part.width === 3
      : part.width === 2 && part.token !== 'S';
    if (!fixed && variable) {
      throw invalidArgument('Ambiguous adjacent numeric datetime fields');
    }
    variable ||= !fixed;
  }
}

function dateParsingMatcher(patternParts: readonly PatternPart[]): RegExp {
  checkNumericRuns(patternParts);
  let source = '^';
  const fields = new Set<string>();
  for (const part of patternParts) {
    if ('literal' in part) {
      source += escapeRegExp(part.literal);
      continue;
    }
    const { token, width } = part;
    const extended = extendedDatePattern(token, width, fields);
    if (extended !== undefined) {
      source += extended;
      continue;
    }
    if (fields.has(token)) {
      throw invalidArgument(`Duplicate date field in pattern: ${token}`);
    }
    fields.add(token);
    if (
      token === 'y' || token === 'M' || token === 'd' || token === 'D' ||
      (['H', 'm', 's'].includes(token) && width <= 2)
    ) {
      let digits: string;
      if (token === 'y' && width !== 2) {
        digits = `\\d{${width},${Math.max(width, 4)}}`;
      } else if (token === 'D') {
        digits = `\\d{${width},3}`;
      } else if (width >= 2) {
        digits = `\\d{${width}}`;
      } else {
        digits = '\\d{1,2}';
      }
      source += `(${digits})`;
      continue;
    }
    throw invalidArgument(
      `Unsupported date parsing pattern: ${token.repeat(width)}`,
    );
  }
  source += '$';
  try {
    return new RegExp(source, 'i');
  } catch (cause) {
    throw invalidArgument('Invalid date parsing pattern', { cause });
  }
}

function parsePattern(input: string, pattern: string) {
  if (pattern.length > maximumDateParsingPatternLength) {
    throw invalidArgument(
      `Date parsing pattern exceeds ${maximumDateParsingPatternLength} ` +
        'characters',
    );
  }
  const patternParts = parts(pattern);
  const matcher = dateParsingMatcher(patternParts);
  const match = matcher.exec(input);
  if (!match) {
    throw invalidArgument(`Invalid date: ${input}`);
  }
  const parsed: Record<string, number> = {};
  let fraction = '';
  let zone = '';
  let group = 1;
  for (const part of patternParts) {
    if ('token' in part) {
      const value = requireValue(match[group++], 'Missing datetime field');
      if (part.token === 'S') {
        fraction = value;
      } else if (['X', 'x', 'Z'].includes(part.token)) {
        zone = value.toUpperCase().replace(/^GMT/, '');
      } else if (part.token === 'M' && part.width >= 3) {
        const month = value.toLowerCase();
        parsed.M = monthNames.findIndex(name =>
          name.slice(0, month.length).toLowerCase() === month
        ) + 1;
      } else {
        parsed[part.token] = Number(value);
      }
    }
  }
  let year = parsed.y ?? 1970;
  if (
    parsed.y !== undefined &&
    patternParts.some((part) =>
      'token' in part && part.token === 'y' && part.width === 2
    )
  ) {
    year += 2000;
  }
  let date: SqlDate;
  if (parsed.D !== undefined) {
    const leap = isLeapYear(BigInt(year));
    if (parsed.D < 1 || parsed.D > (leap ? 366 : 365)) {
      throw invalidArgument(`Invalid date: ${input}`);
    }
    const first = makeDate(year, 1, 1);
    date = { kind: 'date', day: first.day + parsed.D - 1 };
    const fields = dateParts(date);
    if ((parsed.M !== undefined && parsed.M !== fields.month) ||
      (parsed.d !== undefined && parsed.d !== fields.day)) {
      throw invalidArgument(`Conflicting date fields: ${input}`);
    }
  } else {
    date = makeDate(year, parsed.M ?? 1, parsed.d ?? 1);
  }
  return { date, parsed, fraction, zone };
}

export function parseSparkDate(input: string, pattern: string): SqlDate {
  return date(timestampDay(parseSparkTimestamp(input, pattern)));
}

export function parseSparkTimestamp(
  input: string, pattern: string,
): SqlTimestamp {
  const { date, parsed, fraction, zone } = parsePattern(input, pattern);
  const hour = parsed.H ?? 0;
  const minute = parsed.m ?? 0;
  const second = parsed.s ?? 0;
  if (hour > 23 || minute > 59 || second > 59) {
    throw invalidArgument(`Invalid timestamp: ${input}`);
  }
  let offsetSeconds = 0;
  if (zone && zone !== 'Z') {
    const digits = zone.slice(1).replaceAll(':', '').padEnd(6, '0');
    const hours = Number(digits.slice(0, 2));
    const minutes = Number(digits.slice(2, 4));
    const seconds = Number(digits.slice(4, 6));
    if (hours > 18 || minutes > 59 || seconds > 59 ||
      (hours === 18 && (minutes !== 0 || seconds !== 0))) {
      throw invalidArgument(`Invalid timestamp: ${input}`);
    }
    offsetSeconds = (hours * 3600 + minutes * 60 + seconds) *
      (zone[0] === '-' ? -1 : 1);
  }
  const seconds = hour * 3600 + minute * 60 + second - offsetSeconds;
  const nanos = BigInt(fraction.padEnd(6, '0').slice(0, 6) || '0') * 1000n;
  return timestamp(
    BigInt(date.day) * nanosPerDay + BigInt(seconds) * 1000000000n + nanos,
  );
}
