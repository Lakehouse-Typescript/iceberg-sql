import { SqlError } from '../../shared/errors.ts';
import {
  binary,
  date,
  decimal,
  decimalAtScale,
  isDecimal,
  time,
} from '../../values/values.ts';
import type {
  Decimal, SqlType, SqlValue, SqlVariant,
} from '../../values/values.ts';
import type {
  Column,
  ColumnVector,
  IcebergField,
  IcebergFieldType,
  IcebergNestedType,
} from '../../table-source/source.ts';
import { orderedStruct } from '../../values/struct-order.ts';
import { timestamp } from '../../values/timestamp.ts';

export function icebergNestedType(
  declared?: IcebergFieldType,
): IcebergNestedType | undefined {
  if (
    declared &&
    typeof declared !== 'string' &&
    ('fields' in declared || 'element' in declared || 'key' in declared)
  ) {
    return declared;
  }
}

function icebergColumnType(declared: IcebergFieldType): SqlType {
  const type = typeof declared === 'string' ? declared : declared.type;
  if (type.startsWith('decimal(')) {
    return 'decimal';
  }
  if (/^fixed\[\s*[1-9]\d*\s*\]$/.test(type)) {
    return 'binary';
  }
  switch (type) {
    case 'int':
      return 'integer';
    case 'long':
      return 'bigint';
    case 'timestamp_ns':
      return 'timestamp';
    case 'timestamptz_ns':
      return 'timestamptz';
    case 'timestamp':
    case 'timestamptz':
      return type;
    case 'float':
    case 'double':
      return 'double';
    case 'date':
    case 'time':
    case 'binary':
    case 'variant':
    case 'boolean':
    case 'string':
      return type;
    case 'uuid':
      return 'string';
    case 'struct':
    case 'list':
    case 'map':
      if (icebergNestedType(declared)) {
        return type;
      }
      throw new SqlError(
        'INVALID_RESPONSE',
        `Missing Iceberg ${type} field definition`,
      );
    default:
      throw new SqlError(
        'UNSUPPORTED_FEATURE',
        `Unsupported Iceberg SQL type: ${type}`,
      );
  }
}

export function icebergColumn({
  name,
  type,
  required,
  'write-default': writeDefault,
  distinctValues,
}: IcebergField): Column {
  const nested = icebergNestedType(type);
  return {
    name,
    type: icebergColumnType(type),
    nullable: required !== true,
    ...(writeDefault != null && { hasWriteDefault: true }),
    distinctValues,
    icebergType: typeof type === 'string' ? type : type.type,
    ...(nested && { icebergFieldType: nested }),
  };
}

function isArrayValue(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isMapEntry(value: unknown): value is readonly [unknown, unknown] {
  return isArrayValue(value) && value.length === 2 && 0 in value && 1 in value;
}

function mapEntries(
  value: unknown,
): Iterable<readonly [unknown, unknown], unknown, unknown> | undefined {
  if (value instanceof Map) {
    const map: ReadonlyMap<unknown, unknown> = value;
    return map;
  }
  if (isArrayValue(value) && value.every(isMapEntry)) {
    return value;
  }
}

export function convertIcebergField(
  name: string,
  type: IcebergFieldType,
  value: unknown,
): SqlValue {
  if (value === null) {
    return null;
  }
  const nested = icebergNestedType(type);
  if (
    nested?.type === 'struct' &&
    typeof value === 'object' &&
    value !== null
  ) {
    return orderedStruct(nested.fields.map((field) => {
      const inner: unknown = Object.hasOwn(value, field.name)
        ? Reflect.get(value, field.name)
        : null;
      return [
        field.name,
        convertIcebergField(`${name}.${field.name}`, field.type, inner),
      ];
    }));
  }
  if (nested?.type === 'list' && isArrayValue(value)) {
    return {
      kind: 'list',
      elements: value.map((element) =>
        convertIcebergField(`${name}.element`, nested.element, element),
      ),
    };
  }
  if (nested?.type === 'map') {
    const entries = mapEntries(value);
    if (entries) {
      return {
        kind: 'map',
        entries: Array.from(entries, ([key, item]) => [
          convertIcebergField(`${name}.key`, nested.key, key),
          convertIcebergField(`${name}.value`, nested.value, item),
        ]),
      };
    }
  }
  const native = typeof type === 'string' ? type : type.type;
  return convertIcebergValue(
    name,
    icebergColumnType(type),
    value,
    native.endsWith('_ns'),
  );
}

function isIcebergInteger(value: unknown): value is bigint | number {
  return typeof value === 'bigint' ||
    (typeof value === 'number' && Number.isSafeInteger(value));
}

function icebergVariant(value: unknown): SqlVariant | undefined {
  if (
    typeof value === 'object' && value !== null &&
    'metadata' in value && value.metadata instanceof Uint8Array &&
    'value' in value && value.value instanceof Uint8Array
  ) {
    return { kind: 'variant', metadata: value.metadata, value: value.value };
  }
}

export function convertIcebergValue(
  name: string,
  type: SqlType,
  value: unknown,
  nanoseconds: boolean,
): SqlValue {
  if (value === null) {
    return null;
  }
  if (type === 'date' && typeof value === 'number') {
    return date(value);
  }
  if (type === 'time' && isIcebergInteger(value)) {
    return time(BigInt(value));
  }
  if (type === 'binary' && value instanceof Uint8Array) {
    return binary(value);
  }
  if (type === 'variant') {
    const variant = icebergVariant(value);
    if (variant) {
      return variant;
    }
  }
  if (type === 'decimal' && typeof value === 'string') {
    return decimal(value);
  }
  if (type === 'timestamp' || type === 'timestamptz') {
    if (isIcebergInteger(value)) {
      return timestamp(
        BigInt(value) * (nanoseconds ? 1n : 1_000n),
        type === 'timestamptz',
      );
    }
  }
  if (type === 'bigint' && isIcebergInteger(value)) {
    return BigInt(value);
  }
  if (
    (type === 'boolean' && typeof value === 'boolean') ||
    (type === 'string' && typeof value === 'string')
  ) {
    return value;
  }
  if (
    (type === 'integer' || type === 'double') &&
    typeof value === 'number'
  ) {
    return value;
  }
  throw new SqlError(
    'INVALID_RESPONSE',
    `Iceberg column ${name} returned an invalid ${type} value`,
  );
}

export function icebergDecimalVector(
  name: string,
  values: ArrayLike<unknown>,
  scale?: number,
): ColumnVector {
  let recent: Map<string, Decimal> | undefined = new Map();
  let hits = 0;
  function get(index: number): SqlValue {
    const text = values[index];
    if (typeof text === 'bigint' && scale !== undefined) {
      return { kind: 'decimal', coefficient: text, scale };
    }
    if (typeof text !== 'string') {
      return convertIcebergValue(name, 'decimal', text, false);
    }
    const cached = recent?.get(text);
    if (cached) {
      hits++;
      return decimal(cached.coefficient, cached.scale);
    }
    const value = decimal(text);
    if (recent) {
      if (recent.size < 128) {
        recent.set(text, { ...value });
      } else if (hits < 128) {
        recent = undefined;
      }
    }
    return value;
  }
  return {
    get,
    ...(scale !== undefined && {
      decimalCoefficient(index: number) {
        const value = values[index];
        if (typeof value === 'bigint' || value === null) {
          return value;
        }
        const parsed = get(index);
        if (!isDecimal(parsed)) {
          throw new SqlError(
            'INVALID_RESPONSE',
            `Iceberg column ${name} returned an invalid decimal`,
          );
        }
        return parsed.scale === scale
          ? parsed.coefficient
          : decimalAtScale(parsed, 38, scale).coefficient;
      },
    }),
  };
}
