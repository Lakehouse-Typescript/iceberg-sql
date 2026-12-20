import { invalidArgument } from '../shared/errors.ts';
import { compareBytes } from '../shared/bytes.ts';
import { isDecimal, type SqlVariant } from './values.ts';
import { decodeVariantPrimitive } from './variant-primitive.ts';
import { maxVariantDepth, variantType } from './variant-types.ts';
import { variantArrayItems, variantObjectMembers } from './variant.ts';

type Schema = string | DecimalSchema | ArraySchema | ObjectSchema;
type DecimalSchema = { kind: 'decimal'; precision: number; scale: number };
type ArraySchema = { kind: 'array'; element: Schema };
type ObjectSchema = { kind: 'object'; fields: Map<string, Schema> };

function decimalSchema(value: Schema): DecimalSchema | undefined {
  if (value === 'BIGINT') {
    return { kind: 'decimal', precision: 19, scale: 0 };
  }
  if (typeof value === 'object' && value.kind === 'decimal') {
    return value;
  }
}

function merge(left: Schema, right: Schema): Schema {
  if (left === 'VOID') {
    return right;
  }
  if (right === 'VOID') {
    return left;
  }
  if (typeof left === 'string' && left === right) {
    return left;
  }
  if (typeof left === 'object' && left.kind === 'array' &&
    typeof right === 'object' && right.kind === 'array') {
    return { kind: 'array', element: merge(left.element, right.element) };
  }
  if (typeof left === 'object' && left.kind === 'object' &&
    typeof right === 'object' && right.kind === 'object') {
    const fields = new Map(left.fields);
    for (const [name, value] of right.fields) {
      fields.set(name, merge(fields.get(name) ?? 'VOID', value));
    }
    return { kind: 'object', fields };
  }
  const a = decimalSchema(left);
  const b = decimalSchema(right);
  if (a && b) {
    const scale = Math.max(a.scale, b.scale);
    const precision = Math.max(a.precision - a.scale, b.precision - b.scale)
      + scale;
    return precision > 38 ? 'VARIANT' : { kind: 'decimal', precision, scale };
  }
  return 'VARIANT';
}

function readDecimalSchema(
  value: ReturnType<typeof decodeVariantPrimitive>,
): Schema {
  if (!isDecimal(value)) {
    throw invalidArgument('Invalid Iceberg Variant decimal');
  }
  const coefficient = value.coefficient < 0n
    ? -value.coefficient
    : value.coefficient;
  const digits = coefficient.toString().length;
  const precision = Math.max(digits, value.scale);
  if (precision > 38) {
    throw invalidArgument('Invalid Iceberg Variant decimal precision');
  }
  return value.scale === 0 && precision <= 18
    ? 'BIGINT'
    : { kind: 'decimal', precision, scale: value.scale };
}

function readScalarSchema(bytes: Uint8Array, header: number): Schema {
  const value = decodeVariantPrimitive(bytes);
  if ((header & 3) === 1) {
    return 'STRING';
  }
  switch (header >>> 2) {
    case variantType.Null:
      return 'VOID';
    case variantType.True:
    case variantType.False:
      return 'BOOLEAN';
    case variantType.Int8:
    case variantType.Int16:
    case variantType.Int32:
    case variantType.Int64:
      return 'BIGINT';
    case variantType.Double:
      return 'DOUBLE';
    case variantType.Float:
      return 'FLOAT';
    case variantType.Decimal4:
    case variantType.Decimal8:
    case variantType.Decimal16:
      return readDecimalSchema(value);
    case variantType.Date:
      return 'DATE';
    case variantType.TimestampTz:
    case variantType.TimestampTzNanos:
      return 'TIMESTAMP';
    case variantType.Timestamp:
    case variantType.TimestampNanos:
      return 'TIMESTAMP_NTZ';
    case variantType.Time:
      return 'TIME';
    case variantType.Binary:
      return 'BINARY';
    case variantType.String:
    case variantType.Uuid:
      return 'STRING';
    default:
      throw invalidArgument('Unsupported Iceberg Variant type');
  }
}

function readSchema(
  input: SqlVariant, bytes: Uint8Array, depth: number,
): Schema {
  if (depth > maxVariantDepth) {
    throw invalidArgument('Iceberg Variant is too deeply nested');
  }
  const header = bytes[0];
  if (header === undefined) {
    throw invalidArgument('Missing Iceberg Variant value');
  }
  if ((header & 3) === 2) {
    const fields = new Map<string, Schema>();
    for (const [name, value] of variantObjectMembers(input, bytes)) {
      fields.set(name, readSchema(input, value, depth + 1));
    }
    return { kind: 'object', fields };
  }
  if ((header & 3) === 3) {
    let element: Schema = 'VOID';
    for (const value of variantArrayItems(bytes)) {
      element = merge(element, readSchema(input, value, depth + 1));
    }
    return { kind: 'array', element };
  }
  return readScalarSchema(bytes, header);
}

function fieldName(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
    ? name
    : `\`${name.replace(/`/g, '``')}\``;
}

function format(schema: Schema): string {
  if (typeof schema === 'string') {
    return schema;
  }
  if (schema.kind === 'decimal') {
    return `DECIMAL(${schema.precision},${schema.scale})`;
  }
  if (schema.kind === 'array') {
    return `ARRAY<${format(schema.element)}>`;
  }
  const encoder = new TextEncoder();
  const fields = [...schema.fields].sort(([a], [b]) => compareBytes(
    encoder.encode(a), encoder.encode(b), 'Missing Variant field byte',
  ));
  const formatted = fields.map(([name, value]) =>
    `${fieldName(name)}: ${format(value)}`);
  return `OBJECT<${formatted.join(', ')}>`;
}

export function schemaOfVariant(input: SqlVariant): string {
  return format(readSchema(input, input.value, 0));
}
