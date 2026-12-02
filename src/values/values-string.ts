import { invalidArgument } from '../shared/errors.ts';
import { maximumSigned32, minimumSigned32 } from './constants.ts';
export function castFloating(value: string): number {
  const text = value.trim();
  const special = /^([+-]?)(nan|inf(?:inity)?)$/i.exec(text);
  if (special) {
    if (special[2]?.toLowerCase() === 'nan') {
      return NaN;
    }
    return special[1] === '-' ? -Infinity : Infinity;
  }
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[df]?$/i.test(text)) {
    throw invalidArgument(`Invalid floating point value: ${value}`);
  }
  return Number(text.replace(/[df]$/i, ''));
}

export function sparkDoubleString(value: number): string {
  if (Number.isNaN(value)) {
    return 'NaN';
  }
  if (value === Infinity) {
    return 'Infinity';
  }
  if (value === -Infinity) {
    return '-Infinity';
  }
  if (Object.is(value, -0)) {
    return '-0.0';
  }
  if (value === 0) {
    return '0.0';
  }
  const magnitude = Math.abs(value);
  if (magnitude >= 1e7 || magnitude < 1e-3) {
    const [mantissa = '', exponent = '0'] = value.toExponential().split('e');
    const decimalMantissa = mantissa.includes('.') ? mantissa : `${mantissa}.0`;
    return `${decimalMantissa}E${Number(exponent)}`;
  }
  const text = String(value);
  return Number.isInteger(value) ? `${text}.0` : text;
}

export function sparkFloatString(value: number): string {
  const rounded = Math.fround(value);
  if (Number.isNaN(rounded)) {
    return 'NaN';
  }
  if (rounded === Infinity) {
    return 'Infinity';
  }
  if (rounded === -Infinity) {
    return '-Infinity';
  }
  if (Object.is(rounded, -0)) {
    return '-0.0';
  }
  if (rounded === 0) {
    return '0.0';
  }
  const magnitude = Math.abs(rounded);
  const scientific = magnitude >= 1e7 || magnitude < 1e-3;
  for (let precision = 1; precision <= 9; precision++) {
    const candidate = rounded.toPrecision(precision);
    if (Math.fround(Number(candidate)) !== rounded) {
      continue;
    }
    if (scientific) {
      if (precision < 2) {
        continue;
      }
      const [mantissa = '', exponent = '0'] = Number(candidate)
        .toExponential(precision - 1)
        .split('e');
      const decimalMantissa = mantissa.includes('.')
        ? mantissa
        : `${mantissa}.0`;
      return `${decimalMantissa}E${Number(exponent)}`;
    }
    const text = Number(candidate).toString();
    return Number.isInteger(rounded) ? `${text}.0` : text;
  }
  return sparkDoubleString(rounded);
}

export function numericValueType(
  value: number,
): 'integer' | 'bigint' | 'double' {
  if (!Number.isSafeInteger(value)) {
    return 'double';
  }
  return value >= minimumSigned32 && value <= maximumSigned32
    ? 'integer'
    : 'bigint';
}

export function castBooleanText(value: string): boolean {
  const text = value.trim().toLowerCase();
  if (['true', 't', 'yes', 'y', '1'].includes(text)) {
    return true;
  }
  if (['false', 'f', 'no', 'n', '0'].includes(text)) {
    return false;
  }
  throw invalidArgument(`Invalid boolean: ${value}`);
}
