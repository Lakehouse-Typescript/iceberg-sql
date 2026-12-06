import { jsonDecimalParts } from '../values/variant.ts';
import { formatScaledInteger } from '../values/decimal-format.ts';

export function isJsonPrimitive(
  value: unknown,
): value is null | string | boolean | number | bigint {
  return value === null || typeof value === 'string' ||
    typeof value === 'boolean' || typeof value === 'number' ||
    typeof value === 'bigint';
}

export function isJsonRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function stringifyJsonPrimitive(value: unknown): string | undefined {
  if (!isJsonPrimitive(value)) {return;}
  if (value === null) {return 'null';}
  if (typeof value === 'string') {return JSON.stringify(value);}
  if (typeof value === 'boolean') {return value ? 'true' : 'false';}
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'null';
  }
  if (typeof value === 'bigint') {return value.toString();}
}

export function stringifyJsonDocument(value: unknown): string {
  const primitive = stringifyJsonPrimitive(value);
  if (primitive !== undefined) {return primitive;}
  if (Array.isArray(value)) {
    return '[' + value.map(stringifyJsonDocument).join(',') + ']';
  }
  const parsedDecimal = jsonDecimalParts(value);
  if (parsedDecimal) {
    return formatScaledInteger(parsedDecimal.unscaled, parsedDecimal.scale);
  }
  if (isJsonRecord(value)) {
    return '{' + Object.entries(value).map(([key, entry]) =>
      `${JSON.stringify(key)}:${stringifyJsonDocument(entry)}`,
    ).join(',') + '}';
  }
  return 'null';
}
