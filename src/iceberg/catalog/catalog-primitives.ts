import { invalidArgument, SqlError } from '../../shared/errors.ts';
import {
  defaultDecimalPrecision,
  maximumDecimalPrecision,
  maximumSigned32,
  maximumTimestampPrecision,
  microsecondPrecision,
  signed32Bits,
} from '../../values/constants.ts';
import type { DataType } from '../../parser/ast.ts';
import { isTimestampType } from '../../values/temporal-types.ts';
import { icebergSpatialType } from '../../values/spatial.ts';

const icebergFileNestedFieldIdCount = 6;

export type IcebergSqlPrimitive =
  | 'boolean'
  | 'int'
  | 'long'
  | 'float'
  | 'double'
  | 'date'
  | 'time'
  | 'binary'
  | 'uuid'
  | 'variant'
  | 'file'
  | 'timestamp'
  | 'timestamptz'
  | 'timestamp_ns'
  | 'timestamptz_ns'
  | 'string'
  | `fixed[${number}]`
  | `${'geometry' | 'geography'}(${string})`
  | `decimal(${number},${number})`;

function icebergSpecialType({ name, modifiers }: DataType):
  IcebergSqlPrimitive | undefined {
  if (name === 'geometry' || name === 'geography') {
    if (modifiers && modifiers.length !== 1) {
      throw invalidArgument(`${name} expects one SRID`);
    }
    return icebergSpatialType(name, modifiers?.[0] ?? 4326);
  }
  if (name === 'decimal' || name === 'numeric') {
    return icebergDecimal(modifiers);
  }
  if (isTimestampType(name)) {
    return icebergTimestamp(name, modifiers);
  }
  if (name === 'fixed') {
    return icebergFixed(modifiers);
  }
}

function icebergPrimitive({ name, modifiers }: DataType): IcebergSqlPrimitive {
  const special = icebergSpecialType(
    modifiers === undefined ? { name } : { name, modifiers },
  );
  if (special !== undefined) {
    return special;
  }
  if (modifiers && name !== 'varchar') {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      `Unsupported modifiers for ${name}`,
    );
  }
  switch (name) {
    case 'boolean':
    case 'int':
    case 'long':
    case 'float':
    case 'double':
    case 'date':
    case 'time':
    case 'binary':
    case 'uuid':
    case 'variant':
    case 'file':
    case 'string':
      return name;
    case 'integer':
      return 'int';
    case 'bigint':
      return 'long';
    case 'real':
      return 'float';
    case 'double precision':
      return 'double';
    case 'text':
    case 'varchar':
      return 'string';
    default:
      throw new SqlError(
        'UNSUPPORTED_FEATURE',
        `Unsupported Iceberg SQL column type: ${name}`,
      );
  }
}

export function icebergTypedPrimitive(
  type: DataType,
  next: () => number,
): IcebergSqlPrimitive {
  const primitive = icebergPrimitive(type);
  if (primitive === 'file') {
    for (let index = 0; index < icebergFileNestedFieldIdCount; index++) {
      next();
    }
  }
  return primitive;
}

function icebergFixed(
  modifiers: readonly number[] | undefined,
): IcebergSqlPrimitive {
  const [width] = modifiers ?? [];
  if (
    modifiers?.length !== 1 || width === undefined ||
    width < 1 || width > maximumSigned32
  ) {
    throw invalidArgument(
      `FIXED requires one positive ${signed32Bits}-bit byte width`,
    );
  }
  return `fixed[${width}]`;
}

function icebergDecimal(
  modifiers: readonly number[] | undefined,
): IcebergSqlPrimitive {
  const [precision, scale = 0] =
    modifiers ?? [defaultDecimalPrecision, 0];
  if (
    precision === undefined ||
    precision < 1 ||
    precision > maximumDecimalPrecision ||
    scale < 0 ||
    scale > precision ||
    (modifiers?.length ?? 0) > 2
  ) {
    throw invalidArgument(
      'DECIMAL precision and scale must satisfy ' +
        `1 <= precision <= ${maximumDecimalPrecision} and ` +
        '0 <= scale <= precision',
    );
  }
  return `decimal(${precision},${scale})`;
}

function icebergTimestamp(
  name: 'timestamp' | 'timestamptz',
  modifiers: readonly number[] | undefined,
): IcebergSqlPrimitive {
  if (
    !modifiers ||
    (modifiers[0] === microsecondPrecision && modifiers.length === 1)
  ) {
    return name;
  }
  if (
    modifiers[0] === maximumTimestampPrecision &&
    modifiers.length === 1
  ) {
    return `${name}_ns`;
  }
  throw invalidArgument(
    'Iceberg timestamps use microsecond or nanosecond precision',
  );
}
