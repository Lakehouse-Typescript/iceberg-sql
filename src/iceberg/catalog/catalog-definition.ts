import { invalidArgument, SqlError } from '../../shared/errors.ts';
import { icebergNestedType } from '../scan/read-values.ts';
import type { Column, IcebergFieldType } from '../../table-source/source.ts';
import type {
  ColumnDefinition,
  CreateTableStatement,
  DataType,
  PartitionTransform,
} from '../../parser/ast.ts';
import type { IcebergPartitionField } from '../table-metadata.ts';
import { sameIdentifier } from '../../parser/identifiers.ts';

type IcebergSqlPrimitive =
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
  | 'timestamp'
  | 'timestamptz'
  | 'timestamp_ns'
  | 'timestamptz_ns'
  | 'string'
  | `fixed[${number}]`
  | `decimal(${number},${number})`;
export type IcebergSqlColumnType =
  | IcebergSqlPrimitive
  | { type: 'struct'; fields: IcebergSqlField[] }
  | {
      type: 'list';
      'element-id': number;
      element: IcebergSqlColumnType;
      'element-required': boolean;
    }
  | {
      type: 'map';
      'key-id': number;
      key: IcebergSqlColumnType;
      'value-id': number;
      value: IcebergSqlColumnType;
      'value-required': boolean;
    };
interface IcebergSqlField {
  id: number;
  name: string;
  type: IcebergSqlColumnType;
  required: boolean;
  doc?: string;
}

export interface SqlTableDefinition {
  readonly schema: {
    type: 'struct';
    'schema-id': number;
    fields: IcebergSqlField[];
  };
  readonly partitionSpec?: {
    'spec-id': number;
    fields: {
      'field-id': number;
      'source-id': number;
      name: string;
      transform: string;
    }[];
  };
  readonly properties?: Record<string, string> | undefined;
  readonly location?: string | undefined;
}

function icebergPrimitive({
  name,
  modifiers,
}: DataType): IcebergSqlPrimitive {
  if (name === 'decimal' || name === 'numeric') {
    return icebergDecimal(modifiers);
  }
  if (name === 'timestamp' || name === 'timestamptz') {
    return icebergTimestamp(name, modifiers);
  }
  if (name === 'fixed') {
    return icebergFixed(modifiers);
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

function icebergFixed(
  modifiers: readonly number[] | undefined,
): IcebergSqlPrimitive {
  const [width] = modifiers ?? [];
  if (
    modifiers?.length !== 1 || width === undefined ||
    width < 1 || width > 2147483647
  ) {
    throw invalidArgument('FIXED requires one positive 32-bit byte width');
  }
  return `fixed[${width}]`;
}

function icebergDecimal(
  modifiers: readonly number[] | undefined,
): IcebergSqlPrimitive {
  const [precision, scale = 0] = modifiers ?? [38, 0];
  if (
    precision === undefined ||
    precision < 1 ||
    precision > 38 ||
    scale < 0 ||
    scale > precision ||
    (modifiers?.length ?? 0) > 2
  ) {
    throw invalidArgument(
      'DECIMAL precision and scale must satisfy ' +
        '1 <= precision <= 38 and 0 <= scale <= precision',
    );
  }
  return `decimal(${precision},${scale})`;
}

function icebergTimestamp(
  name: 'timestamp' | 'timestamptz',
  modifiers: readonly number[] | undefined,
): IcebergSqlPrimitive {
  if (!modifiers || (modifiers[0] === 6 && modifiers.length === 1)) {
    return name;
  }
  if (modifiers[0] === 9 && modifiers.length === 1) {
    return `${name}_ns`;
  }
  throw invalidArgument(
    'Iceberg timestamps use microsecond or nanosecond precision',
  );
}

function ids(): () => number {
  let id = 0;
  return () => ++id;
}

function validateFieldNames(fields: readonly { name: string }[]): void {
  if (new Set(fields.map(({ name }) => name)).size !== fields.length) {
    throw invalidArgument('Duplicate CREATE TABLE column');
  }
}

function definitionField(
  { name, dataType, required, comment }: ColumnDefinition,
  next: () => number,
): IcebergSqlField {
  return {
    id: next(),
    name,
    type: icebergType(dataType, next),
    required,
    ...(comment === undefined ? {} : { doc: comment }),
  };
}

export function icebergType(
  type: DataType,
  next = ids(),
): IcebergSqlColumnType {
  if (type.fields) {
    validateFieldNames(type.fields);
    return {
      type: 'struct',
      fields: type.fields.map((field) => definitionField(field, next)),
    };
  }
  if (type.element) {
    return {
      type: 'list',
      'element-id': next(),
      element: icebergType(type.element, next),
      'element-required': false,
    };
  }
  if (type.entries) {
    return {
      type: 'map',
      'key-id': next(),
      key: icebergType(type.entries[0], next),
      'value-id': next(),
      value: icebergType(type.entries[1], next),
      'value-required': false,
    };
  }
  return icebergPrimitive(type);
}

export function partitionField(
  { transform: op, source, argument, name }: PartitionTransform,
  fields: readonly { name: string; id?: number }[],
): IcebergPartitionField & { 'source-id': number } {
  const matches = fields.filter(({ name }) => sameIdentifier(name, source));
  if (matches.length > 1) {
    throw new SqlError(
      'AMBIGUOUS_COLUMN',
      `Ambiguous partition source column: ${source}`,
    );
  }
  const [field] = matches;
  if (!field?.id) {
    throw new SqlError(
      'COLUMN_NOT_FOUND',
      `Unknown partition source column: ${source}`,
    );
  }
  const plurals: Record<string, string> = {
    years: 'year',
    months: 'month',
    days: 'day',
    hours: 'hour',
  };
  const transform = plurals[op] ?? op;
  if (
    ![
      'identity',
      'year',
      'month',
      'day',
      'hour',
      'bucket',
      'truncate',
    ].includes(transform)
  ) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      `Unsupported partition transform: ${op}`,
    );
  }
  return {
    'source-id': field.id,
    name: name ?? (transform === 'identity'
      ? field.name
      : `${field.name}_${transform}`),
    transform:
      argument === undefined ? transform : `${transform}[${argument}]`,
  };
}

function sqlTypeForNative(native: string): DataType {
  const fixed = /^fixed\[\s*(\d+)\s*\]$/.exec(native);
  if (fixed) {
    return { name: 'fixed', modifiers: [Number(fixed[1])] };
  }
  const decimal = /^decimal\((\d+),\s*(\d+)\)$/.exec(native);
  if (decimal) {
    return {
      name: 'decimal',
      modifiers: [Number(decimal[1]), Number(decimal[2])],
    };
  }
  if (native === 'timestamp_ns' || native === 'timestamptz_ns') {
    return { name: native.slice(0, -3), modifiers: [9] };
  }
  return { name: native };
}

function reassignType(
  type: IcebergFieldType,
  next: () => number,
): IcebergSqlColumnType {
  const nested = icebergNestedType(type);
  if (nested?.type === 'struct') {
    return {
      type: 'struct',
      fields: nested.fields.map((field) => ({
        id: next(),
        name: field.name,
        type: reassignType(field.type, next),
        required: field.required === true,
      })),
    };
  }
  if (nested?.type === 'list') {
    return {
      type: 'list',
      'element-id': next(),
      element: reassignType(nested.element, next),
      'element-required': nested['element-required'] === true,
    };
  }
  if (nested?.type === 'map') {
    return {
      type: 'map',
      'key-id': next(),
      key: reassignType(nested.key, next),
      'value-id': next(),
      value: reassignType(nested.value, next),
      'value-required': nested['value-required'] === true,
    };
  }
  return icebergPrimitive(
    sqlTypeForNative(typeof type === 'string' ? type : type.type),
  );
}

function inferredColumn(
  { type, icebergType: native, icebergFieldType, name }: Column,
  next: () => number,
): IcebergSqlColumnType {
  if (icebergFieldType) {
    return reassignType(icebergFieldType, next);
  }
  if (native) {
    return icebergPrimitive(sqlTypeForNative(native));
  }
  if (type === 'unknown' || type === 'decimal') {
    throw invalidArgument(
      `Specify a type for CREATE TABLE AS column ${name}` +
        ' with an explicit cast or column definition',
    );
  }
  return icebergPrimitive({ name: type });
}

export function tableDefinition(
  statement: CreateTableStatement,
  source?: readonly Column[],
): SqlTableDefinition {
  const next = ids();
  const fields = statement.columns.map((field) =>
    definitionField(field, next),
  );
  if (source && !fields.length) {
    source.forEach((column, index) =>
      fields.push({
        id: next(),
        name: column.name === '?column?' ? `col${index + 1}` : column.name,
        type: inferredColumn(column, next),
        required: false,
      }),
    );
  }
  if (source && fields.length !== source.length) {
    throw invalidArgument(
      'CREATE TABLE AS source and target have different column counts',
    );
  }
  validateFieldNames(fields);
  const partitions = statement.partitions?.map((field, index) => ({
    ...partitionField(field, fields),
    'field-id': 1000 + index,
  }));
  return {
    schema: { type: 'struct', 'schema-id': 0, fields },
    ...(partitions && {
      partitionSpec: { 'spec-id': 0, fields: partitions },
    }),
    location: statement.location,
    properties: statement.properties,
  };
}
