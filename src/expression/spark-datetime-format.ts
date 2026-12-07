import { invalidArgument } from '../shared/errors.ts';
import { zeroPad } from '../shared/format.ts';
import { escapeRegExp } from '../shared/regexp.ts';
import { requireValue } from '../shared/require-value.ts';
import {
  dateParts,
  dayOfYear,
  isoDayOfWeek,
  makeDate,
} from '../values/values-date.ts';
import { isLeapYear } from '../values/gregorian-date.ts';
import type { SqlDate } from '../values/values-core.ts';
import { timestampDay, timestampParts } from '../values/timestamp.ts';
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
const maximumDateParsingPatternLength = 256;

function monthName(month: number): string {
  return requireValue(monthNames[month - 1], 'Missing month name');
}

function dayName(day: number): string {
  return requireValue(dayNames[day], 'Missing day name');
}

function parts(pattern: string): PatternPart[] {
  const result: PatternPart[] = [];
  for (let index = 0; index < pattern.length;) {
    const character = requireValue(pattern[index], 'Missing pattern character');
    if (character === "'") {
      index++;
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
      result.push({ token: character, width: end - index });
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
        return width <= 9
          ? fraction.slice(0, width)
          : fraction.padEnd(width, '0');
      }
      case 'a': return fields.hour < 12 ? 'AM' : 'PM';
      case 'X':
      case 'x':
        if (width === 1) {
          return 'Z';
        }
        return width === 2 ? '+0000' : '+00:00';
      case 'Z': return '+0000';
      default:
        throw invalidArgument(
          `Unsupported datetime pattern: ${token.repeat(width)}`,
        );
    }
  }).join('');
}

function dateParsingMatcher(
  patternParts: ReturnType<typeof parts>,
): RegExp {
  let source = '^';
  const fields = new Set<string>();
  for (const part of patternParts) {
    if ('literal' in part) {
      source += escapeRegExp(part.literal);
      continue;
    }
    const { token, width } = part;
    if (width > 4) {
      throw invalidArgument(
        `Unsupported date parsing pattern: ${token.repeat(width)}`,
      );
    }
    if (fields.has(token)) {
      throw invalidArgument(`Duplicate date field in pattern: ${token}`);
    }
    fields.add(token);
    if (token === 'y' || token === 'M' || token === 'd' || token === 'D') {
      let digits: string;
      if (token === 'y') {
        digits = width === 2
          ? '\\d{2}'
          : `\\d{${Math.max(1, width)},4}`;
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
    return new RegExp(source);
  } catch (cause) {
    throw invalidArgument('Invalid date parsing pattern', { cause });
  }
}

export function parseSparkDate(
  input: string,
  pattern: string,
): SqlDate {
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
  let group = 1;
  for (const part of patternParts) {
    if ('token' in part) {
      parsed[part.token] = Number(match[group++]);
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
  if (parsed.D !== undefined) {
    const leap = isLeapYear(BigInt(year));
    if (parsed.D < 1 || parsed.D > (leap ? 366 : 365)) {
      throw invalidArgument(`Invalid date: ${input}`);
    }
    const first = makeDate(year, 1, 1);
    return { kind: 'date', day: first.day + parsed.D - 1 };
  }
  return makeDate(year, parsed.M ?? 1, parsed.d ?? 1);
}
