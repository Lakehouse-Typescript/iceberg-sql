const dayMs = 86_400_000;

export interface Decimal {
  readonly kind: 'decimal';
  readonly coefficient: bigint;
  readonly scale: number;
}

export interface SqlDate {
  readonly kind: 'date';
  readonly day: number;
}

export type SqlValue = null | boolean | number | bigint | string | Decimal | SqlDate;
export type SqlRow = readonly SqlValue[];
export type SqlType = 'boolean' | 'integer' | 'bigint' | 'double' | 'string' | 'date' | 'decimal' | 'unknown';

export function decimal(value: string | bigint, scale = 0): Decimal {
  if (typeof value === 'bigint') {
    if (!Number.isSafeInteger(scale) || scale < 0) throw new Error('Invalid decimal scale');
    return { kind: 'decimal', coefficient: value, scale };
  }
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(value);
  if (!match || !(match[2] || match[3])) throw new Error(`Invalid decimal: ${value}`);
  const fraction = match[3] ?? '';
  const coefficient = BigInt(match[1] + (match[2] + fraction || '0'));
  const places = fraction.length - Number(match[4] ?? 0);
  if (!Number.isSafeInteger(places) || Math.abs(places) > 10_000) throw new Error('Decimal exponent is outside the supported range');
  return places < 0
    ? decimal(coefficient * power10(-places))
    : decimal(coefficient, places);
}

export function decimalAtScale(value: Decimal, precision: number, scale: number, round = false): Decimal {
  if (!Number.isSafeInteger(precision) || !Number.isSafeInteger(scale) ||
      precision < 1 || precision > 38 || scale < 0 || scale > precision) {
    throw new Error('Decimal precision and scale must satisfy 1 <= precision <= 38 and 0 <= scale <= precision');
  }
  const difference = scale - value.scale;
  let coefficient = value.coefficient;
  if (difference >= 0) {
    if (difference >= precision && coefficient !== 0n) throw new Error('Decimal exceeds target precision');
    coefficient *= power10(difference);
  } else {
    const factor = power10(-difference);
    const remainder = coefficient % factor;
    if (remainder !== 0n && !round) throw new Error('Decimal exceeds target scale. Use an explicit CAST to round it.');
    coefficient /= factor;
    const absolute = remainder < 0n ? -remainder : remainder;
    if (round && absolute * 2n >= factor) coefficient += remainder < 0n ? -1n : 1n;
  }
  const limit = power10(precision);
  if (coefficient >= limit || coefficient <= -limit) throw new Error('Decimal exceeds target precision');
  return decimal(coefficient, scale);
}

export function formatDecimal(value: Decimal): string {
  const negative = value.coefficient < 0n;
  const absolute = negative ? -value.coefficient : value.coefficient;
  const digits = String(absolute).padStart(value.scale + 1, '0');
  const magnitude = value.scale === 0 ? digits : `${digits.slice(0, -value.scale)}.${digits.slice(-value.scale)}`;
  return negative ? `-${magnitude}` : magnitude;
}

export function date(value: string | number): SqlDate {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return { kind: 'date', day: value };
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`Invalid date: ${value}`);
  }
  const day = Date.parse(`${value}T00:00:00Z`) / dayMs;
  if (!Number.isSafeInteger(day) || formatDate({ kind: 'date', day }) !== value) {
    throw new Error(`Invalid date: ${value}`);
  }
  return { kind: 'date', day };
}

export function formatDate(value: SqlDate): string {
  return new Date(value.day * dayMs).toISOString().split('T')[0];
}

export function dateYear(value: SqlDate): number {
  return new Date(value.day * dayMs).getUTCFullYear();
}

export function isDecimal(value: SqlValue): value is Decimal {
  return value !== null && typeof value === 'object' && value.kind === 'decimal';
}

export function isDate(value: SqlValue): value is SqlDate {
  return value !== null && typeof value === 'object' && value.kind === 'date';
}

export function sqlString(value: Exclude<SqlValue, null>): string {
  if (isDecimal(value)) return formatDecimal(value);
  if (isDate(value)) return formatDate(value);
  return String(value);
}

export function sqlNumber(value: SqlValue): number {
  if (typeof value === 'number' || typeof value === 'bigint') return Number(value);
  if (isDecimal(value)) return Number(value.coefficient) / 10 ** value.scale;
  throw new Error(`Expected a numeric value, received ${value}`);
}

const powers = Array.from({ length: 39 }, (_, scale) => 10n ** BigInt(scale));

function power10(scale: number): bigint {
  return powers[scale] ?? 10n ** BigInt(scale);
}

function asDecimal(value: SqlValue): Decimal {
  if (isDecimal(value)) return value;
  if (typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value))) {
    return decimal(BigInt(value));
  }
  if (typeof value === 'number' && Number.isFinite(value)) return decimal(String(value));
  throw new Error(`Expected a decimal-compatible value, received ${value}`);
}

function align(left: Decimal, right: Decimal): [bigint, bigint, number] {
  if (left.scale === right.scale) return [left.coefficient, right.coefficient, left.scale];
  const scale = Math.max(left.scale, right.scale);
  return [left.coefficient * power10(scale - left.scale), right.coefficient * power10(scale - right.scale), scale];
}

export function arithmetic(op: '+' | '-' | '*' | '/' | '%', left: SqlValue, right: SqlValue): SqlValue {
  if (left === null || right === null) return null;
  if (op === '/') return sqlNumber(left) / sqlNumber(right);
  if (isDecimal(left) || isDecimal(right)) {
    const l = asDecimal(left);
    const r = asDecimal(right);
    if (op === '*') return decimal(l.coefficient * r.coefficient, l.scale + r.scale);
    const [a, b, scale] = align(l, r);
    return decimal(op === '+' ? a + b : op === '-' ? a - b : a % b, scale);
  }
  if ((typeof left === 'bigint' || typeof right === 'bigint') &&
      (typeof left === 'bigint' || typeof left === 'number' && Number.isSafeInteger(left)) &&
      (typeof right === 'bigint' || typeof right === 'number' && Number.isSafeInteger(right))) {
    const l = BigInt(left);
    const r = BigInt(right);
    return op === '+' ? l + r : op === '-' ? l - r : op === '*' ? l * r : l % r;
  }
  const l = sqlNumber(left);
  const r = sqlNumber(right);
  const result = op === '+' ? l + r : op === '-' ? l - r : op === '*' ? l * r : l % r;
  if (Number.isSafeInteger(l) && Number.isSafeInteger(r)) {
    if (result === 0) return 0;
    if (op !== '%' && !Number.isSafeInteger(result)) return arithmetic(op, BigInt(l), BigInt(r));
  }
  return result;
}

export function compare(left: Exclude<SqlValue, null>, right: Exclude<SqlValue, null>): number {
  if (isDecimal(left) || isDecimal(right)) {
    const [a, b] = align(asDecimal(left), asDecimal(right));
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (isDate(left) && isDate(right)) return left.day - right.day;
  if (typeof left === 'object' || typeof right === 'object' ||
      typeof left !== typeof right && !(['number', 'bigint'].includes(typeof left) && ['number', 'bigint'].includes(typeof right))) {
    throw new Error(`Values are not comparable: ${sqlString(left)}, ${sqlString(right)}`);
  }
  if (typeof left === 'number' && Number.isNaN(left)) return typeof right === 'number' && Number.isNaN(right) ? 0 : 1;
  if (typeof right === 'number' && Number.isNaN(right)) return -1;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function equal(left: SqlValue, right: SqlValue): boolean | null {
  return left === null || right === null ? null : compare(left, right) === 0;
}

export function truth(value: SqlValue): boolean | null {
  if (value === null || typeof value === 'boolean') return value;
  throw new Error(`Expected a boolean value, received ${sqlString(value)}`);
}

export function keyPart(value: SqlValue): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return `s${value}`;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (isDate(value)) return `d${value.day}`;
  if (isDecimal(value) || typeof value === 'number' && Number.isFinite(value) && /e/i.test(String(value))) {
    const exact = isDecimal(value) ? value : decimal(String(value));
    return 'n' + formatDecimal(exact).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  }
  return `n${String(value)}`;
}

export function rowKey(values: SqlRow): string {
  return JSON.stringify(values.map(keyPart));
}
