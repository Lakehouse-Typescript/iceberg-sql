import { requireValue } from '../shared/require-value.ts';

export const jsonDecimalBrand: unique symbol = Symbol('json-decimal');

export interface VariantDecimal {
  readonly [jsonDecimalBrand]: true;
  readonly unscaled: bigint;
  readonly scale: number;
}

export function isVariantDecimal(value: unknown): value is VariantDecimal {
  return typeof value === 'object' && value !== null &&
    jsonDecimalBrand in value;
}

export function jsonDecimalParts(
  value: unknown,
): { readonly unscaled: bigint; readonly scale: number } | undefined {
  if (!isVariantDecimal(value)) {return;}
  return { unscaled: value.unscaled, scale: value.scale };
}

function jsonDecimal(
  raw: string,
  preserveFloatFormatting = false,
): VariantDecimal | undefined {
  const match = /^(-?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!match) {return;}
  const sign = match[1] === '-' ? -1n : 1n;
  const fraction = match[3] ?? '';
  const digits = requireValue(match[2], 'Missing JSON decimal digits') +
    fraction;
  if (digits.length > 38) {return;}
  const exponent = Number(match[4] ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 76) {return;}
  let unscaled = BigInt(digits) * sign;
  let scale = fraction.length - exponent;
  if (scale > 38 || digits.length + Math.max(0, -scale) > 38) {return;}
  if (scale < 0) {
    unscaled *= 10n ** BigInt(-scale);
    scale = 0;
  }
  if (preserveFloatFormatting) {
    if (scale === 0) {
      unscaled *= 10n;
      scale = 1;
    }
    while (scale > 1 && unscaled % 10n === 0n) {
      unscaled /= 10n;
      scale--;
    }
  } else {
    while (scale > 0 && unscaled % 10n === 0n) {
      unscaled /= 10n;
      scale--;
    }
  }
  return { [jsonDecimalBrand]: true, unscaled, scale };
}

export function parseJsonDocument(
  text: string,
  preserveFloatFormatting = false,
): unknown {
  type ParseContext = { readonly source?: string };
  type Reviver = (
    this: unknown,
    key: string,
    value: unknown,
    context?: ParseContext,
  ) => unknown;
  const reviver: Reviver = function (_key, value, context) {
    if (typeof value !== 'number' || !context?.source) {return value;}
    const source = context.source;
    if (/^-?(?:0|[1-9]\d*)$/.test(source)) {
      if (source === '-0') {return -0;}
      if (source.length > 40) {return value;}
      const exact = BigInt(source);
      return exact >= BigInt(Number.MIN_SAFE_INTEGER) &&
          exact <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(exact)
        : exact;
    }
    return jsonDecimal(source, preserveFloatFormatting) ?? value;
  };
  const parsed: unknown = Reflect.apply(JSON.parse, JSON, [text, reviver]);
  return parsed;
}
