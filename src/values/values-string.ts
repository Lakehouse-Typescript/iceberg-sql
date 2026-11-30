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
