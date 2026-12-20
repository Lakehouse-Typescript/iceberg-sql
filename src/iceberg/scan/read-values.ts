import { SqlError } from '../../shared/errors.ts';
import {
  maximumDecimalPrecision, nanosecondsPerMicrosecond,
} from '../../values/constants.ts';
import {
  binary, file,
  date,
  decimal,
  decimalAtScale,
  isDecimal,
  time,
} from '../../values/values.ts';
import type {
  Decimal, SqlFile, SqlType, SqlValue, SqlVariant,
} from '../../values/values.ts';
import type {
  ColumnVector,
  IcebergColumn,
  IcebergField,
  IcebergFieldType,
  IcebergNestedType,
} from '../../table-source/source.ts';
import { orderedStruct } from '../../values/struct-order.ts';
import { timestamp } from '../../values/timestamp.ts';
import { isTimestampType } from '../../values/temporal-types.ts';
import {
  icebergSpatialKind, icebergSpatialSrid, spatialValue,
} from '../../values/spatial.ts';

const decimalVectorCacheCapacity = 128;
const decimalVectorCacheHitLimit = 128;
function isBinaryIcebergType(type: string): boolean {
  return /^fixed\[\s*[1-9]\d*\s*\]$/.test(type);
}

type IcebergFileValue = Record<
  string,
  string | bigint | Uint8Array | null
> & {
  uri: string | null;
  offset: bigint | null;
  size: bigint | null;
  content_type: string | null;
  checksum: string | null;
  inline: Uint8Array | null;
};

const sourceFiles = new WeakMap<SqlFile, IcebergFileValue>();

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
  const spatial = icebergSpatialKind(type);
  if (spatial) {
    icebergSpatialSrid(type);
    return spatial;
  }
  return nonSpatialColumnType(declared, type);
}

function nonSpatialColumnType(
  declared: IcebergFieldType, type: string,
): SqlType {
  if (type.startsWith('decimal(')) {
    return 'decimal';
  }
  if (isBinaryIcebergType(type)) {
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
    case 'unknown':
    case 'file':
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
}: IcebergField): IcebergColumn {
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
  if (
    typeof value === 'object' && value !== null &&
    !(value instanceof Uint8Array) && !('kind' in value)
  ) {
    return Object.entries(value);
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
  if (native === 'file') {
    return convertIcebergFile(name, value);
  }
  return convertIcebergValue(
    name,
    icebergColumnType(type),
    value,
    native.endsWith('_ns'),
    native,
  );
}

function fileInteger(
  name: string,
  field: string,
  value: unknown,
): bigint | null {
  if (value == null) {
    return null;
  }
  if (
    typeof value === 'bigint' ||
    (typeof value === 'number' && Number.isSafeInteger(value))
  ) {
    return BigInt(value);
  }
  throw new SqlError(
    'INVALID_RESPONSE',
    `Iceberg column ${name} returned an invalid FILE ${field}`,
  );
}

function convertIcebergFile(name: string, value: unknown): SqlFile {
  if (typeof value !== 'object' || value === null) {
    throw new SqlError(
      'INVALID_RESPONSE',
      `Iceberg column ${name} returned an invalid FILE value`,
    );
  }
  const uri: unknown = Reflect.get(value, 'uri');
  const contentType: unknown = Reflect.get(value, 'content_type');
  const checksum: unknown = Reflect.get(value, 'checksum');
  const bytes: unknown = Reflect.get(value, 'inline');
  if (
    (uri != null && typeof uri !== 'string') ||
    (contentType != null && typeof contentType !== 'string') ||
    (checksum != null && typeof checksum !== 'string') ||
    (bytes != null && !(bytes instanceof Uint8Array))
  ) {
    throw new SqlError(
      'INVALID_RESPONSE',
      `Iceberg column ${name} returned an invalid FILE value`,
    );
  }
  try {
    const offset = fileInteger(name, 'offset', Reflect.get(value, 'offset'));
    const size = fileInteger(name, 'size', Reflect.get(value, 'size'));
    const source: IcebergFileValue = {
      uri: uri ?? null,
      offset,
      size,
      content_type: contentType ?? null,
      checksum: checksum ?? null,
      inline: bytes ?? null,
    };
    const result = file({
      uri: source.uri,
      offset: source.offset,
      size: source.size,
      content_type: source.content_type,
      checksum: source.checksum,
      inline: source.inline === null ? null : binary(source.inline),
    });
    sourceFiles.set(result, source);
    return result;
  } catch (error) {
    throw new SqlError(
      'INVALID_RESPONSE',
      `Iceberg column ${name} returned an invalid FILE value`,
      { cause: error },
    );
  }
}

export function writeIcebergFile(
  value: SqlFile,
): Record<string, string | bigint | Uint8Array | null> {
  const source = sourceFiles.get(value);
  if (source) {
    return source;
  }
  return {
    uri: value.uri,
    offset: value.offset,
    size: value.size,
    content_type: value.content_type,
    checksum: value.checksum,
    inline: value.inline?.bytes ?? null,
  };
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
  nativeType?: string,
): SqlValue {
  if (value === null || type === 'unknown') {
    return null;
  }
  if (
    (type === 'geometry' || type === 'geography') &&
    value instanceof Uint8Array
  ) {
    try {
      return spatialValue(type, value, icebergSpatialSrid(nativeType ?? type));
    } catch (cause) {
      throw new SqlError(
        'INVALID_RESPONSE', `Invalid Iceberg ${type} in column ${name}`,
        { cause },
      );
    }
  }
  return type === 'file'
    ? convertIcebergFile(name, value)
    : convertIcebergScalar(name, type, value, nanoseconds);
}

function convertIcebergScalar(
  name: string,
  type: Exclude<SqlType, 'file'>,
  value: unknown,
  nanoseconds: boolean,
): SqlValue {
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
  if (isTimestampType(type)) {
    if (isIcebergInteger(value)) {
      return timestamp(
        BigInt(value) * (nanoseconds ? 1n : nanosecondsPerMicrosecond),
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
      if (recent.size < decimalVectorCacheCapacity) {
        recent.set(text, { ...value });
      } else if (hits < decimalVectorCacheHitLimit) {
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
          throw new SqlError('INTERNAL_ERROR', 'Expected a decimal value');
        }
        return parsed.scale === scale
          ? parsed.coefficient
          : decimalAtScale(parsed, maximumDecimalPrecision, scale).coefficient;
      },
    }),
  };
}
