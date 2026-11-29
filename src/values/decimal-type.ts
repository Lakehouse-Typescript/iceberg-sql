import { SqlError } from '../shared/errors.ts';
import { asDecimal, decimal, decimalAtScale } from './values-core.ts';
import type { Decimal, SqlType, SqlValue } from './values-core.ts';

export interface DecimalType {
  readonly precision: number;
  readonly scale: number;
}

export function integralLiteral(text: string): number | bigint | Decimal {
  const value = BigInt(text);
  if (value >= -2147483648n && value <= 2147483647n) {
    return Number(value);
  }
  if (value >= -9223372036854775808n && value <= 9223372036854775807n) {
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
  if (decimalValueType(value).precision > 38) {
    throw new SqlError(
      'NUMERIC_OUT_OF_RANGE',
      `Decimal literal exceeds precision 38: ${text}`,
    );
  }
  return value;
}

export function integralDecimalType(
  type: SqlType,
): DecimalType | undefined {
  if (type === 'integer' || type === 'bigint') {
    return { precision: type === 'integer' ? 10 : 20, scale: 0 };
  }
}

export function floatingDecimalType(singlePrecision: boolean): DecimalType {
  return singlePrecision
    ? { precision: 14, scale: 7 }
    : { precision: 30, scale: 15 };
}

export function mergeDecimalTypes(
  a: DecimalType,
  b: DecimalType,
): DecimalType {
  const integral = Math.max(a.precision - a.scale, b.precision - b.scale);
  const scale = Math.min(
    Math.max(a.scale, b.scale),
    Math.max(0, 38 - integral),
  );
  return { precision: Math.min(38, integral + scale), scale };
}

export type DecimalOperator = '+' | '-' | '*' | '/' | '%';

export function decimalArithmeticType(
  op: DecimalOperator,
  left: DecimalType,
  right: DecimalType,
): DecimalType {
  const a = left.precision - left.scale;
  const b = right.precision - right.scale;
  let scale = Math.max(left.scale, right.scale);
  let precision: number;
  switch (op) {
    case '+':
    case '-':
      precision = Math.max(a, b) + scale + 1;
      break;
    case '*':
      scale = left.scale + right.scale;
      precision = left.precision + right.precision + 1;
      break;
    case '/':
      scale = Math.max(6, left.scale + right.precision + 1);
      precision = a + right.scale + scale;
      break;
    case '%':
      precision = Math.min(a, b) + scale;
      break;
  }
  return precision <= 38
    ? { precision, scale }
    : {
        precision: 38,
        scale: Math.max(38 - precision + scale, Math.min(6, scale)),
      };
}

export function decimalAggregateType(
  name: 'sum' | 'avg',
  input: DecimalType,
): DecimalType {
  return {
    precision: Math.min(38, input.precision + (name === 'avg' ? 4 : 10)),
    scale: Math.min(38, input.scale + (name === 'avg' ? 4 : 0)),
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
    precision: Math.min(38, Math.max(integral + scale, 1 - places)),
    scale,
  };
}

export function promoteDecimalValue(
  value: SqlValue,
  type: DecimalType,
): SqlValue {
  return value === null ? null : decimalResult(asDecimal(value), type);
}
