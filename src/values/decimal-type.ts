import { SqlError } from '../shared/errors.ts';
import {
  maximumDecimalPrecision,
  maximumSigned32BigInt,
  maximumSigned64,
  minimumSigned32BigInt,
  minimumSigned64,
} from './constants.ts';
import { asDecimal, decimal, decimalAtScale } from './values-core.ts';
import type { Decimal, SqlType, SqlValue } from './values-core.ts';

const integerDecimalPrecision = 10;
const bigintDecimalPrecision = 20;
const singlePrecisionDecimalType: DecimalType = { precision: 14, scale: 7 };
const doublePrecisionDecimalType: DecimalType = { precision: 30, scale: 15 };
const decimalAddPrecisionGuard = 1;
const decimalDivisionMinimumScale = 6;
const averagePrecisionIncrement = 4;
const sumPrecisionIncrement = 10;
const averageScaleIncrement = 4;

export interface DecimalType {
  readonly precision: number;
  readonly scale: number;
}

export function integralLiteral(text: string): number | bigint | Decimal {
  const value = BigInt(text);
  if (value >= minimumSigned32BigInt && value <= maximumSigned32BigInt) {
    return Number(value);
  }
  if (value >= minimumSigned64 && value <= maximumSigned64) {
    return value;
  }
  return decimalLiteral(text);
}

export function decimalType(
  type: string | undefined,
): DecimalType | undefined {
  const match = /^decimal\(\s*(\d+)\s*,\s*(\d+)\s*\)$/i.exec(type ?? '');
  if (match) {
    return { precision: Number(match[1]), scale: Number(match[2]) };
  }
}

export function decimalTypeName({ precision, scale }: DecimalType): string {
  return `decimal(${precision},${scale})`;
}

export function decimalValueType({
  coefficient,
  scale,
}: Decimal): DecimalType {
  return {
    precision: Math.max(
      scale,
      String(coefficient < 0n ? -coefficient : coefficient).length,
    ),
    scale,
  };
}

export function decimalLiteral(text: string): Decimal {
  const value = decimal(text);
  if (decimalValueType(value).precision > maximumDecimalPrecision) {
    throw new SqlError(
      'NUMERIC_OUT_OF_RANGE',
      `Decimal literal exceeds precision ${maximumDecimalPrecision}: ${text}`,
    );
  }
  return value;
}

export function integralDecimalType(
  type: SqlType,
): DecimalType | undefined {
  if (type === 'integer' || type === 'bigint') {
    return {
      precision:
        type === 'integer' ? integerDecimalPrecision : bigintDecimalPrecision,
      scale: 0,
    };
  }
}

export function floatingDecimalType(singlePrecision: boolean): DecimalType {
  return singlePrecision
    ? singlePrecisionDecimalType
    : doublePrecisionDecimalType;
}

export function mergeDecimalTypes(
  left: DecimalType,
  right: DecimalType,
): DecimalType {
  const integral = Math.max(
    left.precision - left.scale,
    right.precision - right.scale,
  );
  const scale = Math.min(
    Math.max(left.scale, right.scale),
    Math.max(0, maximumDecimalPrecision - integral),
  );
  return {
    precision: Math.min(maximumDecimalPrecision, integral + scale),
    scale,
  };
}

export type DecimalOperator = '+' | '-' | '*' | '/' | '%';

export function decimalArithmeticType(
  op: DecimalOperator,
  left: DecimalType,
  right: DecimalType,
): DecimalType {
  const leftIntegralDigits = left.precision - left.scale;
  const rightIntegralDigits = right.precision - right.scale;
  let scale = Math.max(left.scale, right.scale);
  let precision: number;
  switch (op) {
    case '+':
    case '-':
      precision = Math.max(leftIntegralDigits, rightIntegralDigits) +
        scale + decimalAddPrecisionGuard;
      break;
    case '*':
      scale = left.scale + right.scale;
      precision = left.precision + right.precision + 1;
      break;
    case '/':
      scale = Math.max(
        decimalDivisionMinimumScale,
        left.scale + right.precision + decimalAddPrecisionGuard,
      );
      precision = leftIntegralDigits + right.scale + scale;
      break;
    case '%':
      precision = Math.min(leftIntegralDigits, rightIntegralDigits) + scale;
      break;
  }
  return precision <= maximumDecimalPrecision
    ? { precision, scale }
    : {
        precision: maximumDecimalPrecision,
        scale: Math.max(
          maximumDecimalPrecision - precision + scale,
          Math.min(decimalDivisionMinimumScale, scale),
        ),
      };
}

export function decimalAggregateType(
  name: 'sum' | 'avg',
  input: DecimalType,
): DecimalType {
  return {
    precision: Math.min(
      maximumDecimalPrecision,
      input.precision +
        (name === 'avg' ? averagePrecisionIncrement : sumPrecisionIncrement),
    ),
    scale: Math.min(
      maximumDecimalPrecision,
      input.scale + (name === 'avg' ? averageScaleIncrement : 0),
    ),
  };
}

export function decimalResult(value: Decimal, type: DecimalType): Decimal {
  return decimalAtScale(value, type.precision, type.scale, true);
}

export function decimalRoundType(
  input: DecimalType,
  places: number,
): DecimalType {
  const integral = input.precision - input.scale + 1;
  const scale = Math.min(input.scale, Math.max(0, places));
  return {
    precision: Math.min(
      maximumDecimalPrecision,
      Math.max(integral + scale, 1 - places),
    ),
    scale,
  };
}

export function promoteDecimalValue(
  value: SqlValue,
  type: DecimalType,
): SqlValue {
  return value === null ? null : decimalResult(asDecimal(value), type);
}
