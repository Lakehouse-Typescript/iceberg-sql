import { jsonDecimalParts } from '../values/variant.ts';

export function isJsonRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function stringifyJsonDocument(value: unknown): string {
  if (value === null) {return 'null';}
  if (typeof value === 'string') {return JSON.stringify(value);}
  if (typeof value === 'boolean') {return value ? 'true' : 'false';}
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'null';
  }
  if (typeof value === 'bigint') {return value.toString();}
  if (Array.isArray(value)) {
    return '[' + value.map(stringifyJsonDocument).join(',') + ']';
  }
  const parsedDecimal = jsonDecimalParts(value);
  if (parsedDecimal) {
    const digits = parsedDecimal.unscaled.toString();
    const scale = parsedDecimal.scale;
    const negative = digits.startsWith('-');
    const absolute = negative ? digits.slice(1) : digits;
    const padded = absolute.padStart(scale + 1, '0');
    const integer = scale ? padded.slice(0, -scale) : padded;
    const fraction = scale ? '.' + padded.slice(-scale) : '';
    return (negative ? '-' : '') + integer + fraction;
  }
  if (isJsonRecord(value)) {
    return '{' + Object.entries(value).map(([key, entry]) =>
      `${JSON.stringify(key)}:${stringifyJsonDocument(entry)}`,
    ).join(',') + '}';
  }
  return 'null';
}
