import { invalidArgument, SqlError } from '../../shared/errors.ts';
import { maximumTimestampPrecision } from '../../values/constants.ts';
import {
  defaultIcebergFormatVersion,
  fileAndConstraintsFormatVersion,
  isSupportedIcebergFormatVersion,
  spatialFormatVersion,
} from '../format-version.ts';
import { icebergNestedType } from '../scan/read-values.ts';
import {
  icebergSpatialKind, icebergSpatialSrid,
} from '../../values/spatial.ts';
import { icebergTypedPrimitive } from './catalog-primitives.ts';
import type { IcebergSqlPrimitive } from './catalog-primitives.ts';
import {
  icebergDefaultValue, icebergTableConstraint,
} from './catalog-v4.ts';
import type { SqlConstraintInput } from './catalog-v4.ts';
import type {
  EngineColumn,
  IcebergFieldType,
} from '../../table-source/source.ts';
import type {
  ColumnDefinition,
  CreateTableStatement,
  DataType,
  PartitionTransform,
} from '../../parser/ast.ts';
import type { IcebergPartitionField } from '../table-metadata.ts';
import {
  hasDuplicateIdentifiers,
  identifierKey,
  sameIdentifier,
} from '../../parser/identifiers.ts';
import { uniqueMatch } from '../../shared/unique-match.ts';

const firstIcebergPartitionFieldId = 1_000;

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
export interface IcebergSqlField {
  id: number;
  name: string;
  type: IcebergSqlColumnType;
  required: boolean;
  doc?: string;
  'initial-default'?: unknown;
  'write-default'?: unknown;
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
  readonly constraints?: readonly SqlConstraintInput[] | undefined;
}

function ids(): () => number {
  let id = 0;
  return () => ++id;
}

function validateFieldNames(fields: readonly { name: string }[]): void {
  if (hasDuplicateIdentifiers(fields.map(({ name }) => name))) {
    throw invalidArgument('Duplicate CREATE TABLE column');
  }
}

function definitionField(
  { name, dataType, required, comment, defaultExpression }: ColumnDefinition,
  next: () => number,
  formatVersion: number,
): IcebergSqlField {
  const id = next();
  const type = icebergType(dataType, next, formatVersion);
  const field: IcebergSqlField = {
    id,
    name,
    type,
    required,
    ...(comment === undefined ? {} : { doc: comment }),
  };
  if (defaultExpression !== undefined) {
    const value = icebergDefaultValue(
      type,
      defaultExpression,
      required,
      formatVersion,
    );
    if ('initial' in value) {
      field['initial-default'] = value.initial;
    }
    field['write-default'] = value.write;
  }
  return field;
}

export function icebergType(
  type: DataType,
  next = ids(),
  formatVersion = defaultIcebergFormatVersion,
): IcebergSqlColumnType {
  if (
    (type.name === 'geometry' || type.name === 'geography') &&
    formatVersion < spatialFormatVersion
  ) {
    throw invalidArgument('Spatial columns require Iceberg format version 3');
  }
  if (type.fields) {
    validateFieldNames(type.fields);
    return {
      type: 'struct',
      fields: type.fields.map((field) =>
        definitionField(field, next, formatVersion)
      ),
    };
  }
  if (type.element) {
    return {
      type: 'list',
      'element-id': next(),
      element: icebergType(type.element, next, formatVersion),
      'element-required': false,
    };
  }
  if (type.entries) {
    return {
      type: 'map',
      'key-id': next(),
      key: icebergType(type.entries[0], next, formatVersion),
      'value-id': next(),
      value: icebergType(type.entries[1], next, formatVersion),
      'value-required': false,
    };
  }
  return icebergTypedPrimitive(type, next);
}

export function partitionField(
  { transform: op, source, argument, name }: PartitionTransform,
  fields: readonly { name: string; id?: number; type?: IcebergFieldType }[],
): IcebergPartitionField & { 'source-id': number } {
  const field = uniqueMatch(
    fields,
    ({ name }) => sameIdentifier(name, source),
    () => new SqlError(
      'AMBIGUOUS_COLUMN',
      `Ambiguous partition source column: ${source}`,
    ),
  );
  if (!field?.id) {
    throw new SqlError(
      'COLUMN_NOT_FOUND',
      `Unknown partition source column: ${source}`,
    );
  }
  if (field.type === 'file') {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      `FILE column cannot be partitioned: ${source}`,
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
  const suffix = transform === 'truncate' ? 'trunc' : transform;
  return {
    'source-id': field.id,
    name: name ?? (transform === 'identity'
      ? field.name
      : `${field.name}_${suffix}`),
    transform:
      argument === undefined ? transform : `${transform}[${argument}]`,
  };
}

function sqlTypeForNative(native: string): DataType {
  const spatial = icebergSpatialKind(native);
  if (spatial) {
    return { name: spatial, modifiers: [icebergSpatialSrid(native)] };
  }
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
    return {
      name: native.slice(0, -'_ns'.length),
      modifiers: [maximumTimestampPrecision],
    };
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
  return icebergTypedPrimitive(
    sqlTypeForNative(typeof type === 'string' ? type : type.type),
    next,
  );
}

function inferredColumn(
  { type, icebergType: native, icebergFieldType, name }: EngineColumn,
  next: () => number,
): IcebergSqlColumnType {
  if (icebergFieldType) {
    return reassignType(icebergFieldType, next);
  }
  if (native) {
    return icebergTypedPrimitive(sqlTypeForNative(native), next);
  }
  if (type === 'unknown' || type === 'decimal') {
    throw invalidArgument(
      `Specify a type for CREATE TABLE AS column ${name}` +
        ' with an explicit cast or column definition',
    );
  }
  if (type === 'geometry' || type === 'geography') {
    throw invalidArgument(
      `Specify a fixed spatial SRID for CREATE TABLE AS column ${name}`,
    );
  }
  return icebergTypedPrimitive({ name: type }, next);
}

function containsSpatial(type: IcebergSqlColumnType): boolean {
  if (typeof type === 'string') {
    return icebergSpatialKind(type) !== undefined;
  }
  if (type.type === 'struct') {
    return type.fields.some(({ type: field }) => containsSpatial(field));
  }
  if (type.type === 'list') {
    return containsSpatial(type.element);
  }
  return containsSpatial(type.key) || containsSpatial(type.value);
}

function containsFile(type: IcebergSqlColumnType): boolean {
  if (type === 'file') {
    return true;
  }
  if (typeof type === 'string') {
    return false;
  }
  if (type.type === 'struct') {
    return type.fields.some(({ type: field }) => containsFile(field));
  }
  if (type.type === 'list') {
    return containsFile(type.element);
  }
  return containsFile(type.key) || containsFile(type.value);
}

export function tableDefinition(
  statement: CreateTableStatement,
  source?: readonly EngineColumn[],
): SqlTableDefinition {
  const next = ids();
  const formatVersion = Number(
    statement.properties?.['format-version'] ?? defaultIcebergFormatVersion,
  );
  if (!isSupportedIcebergFormatVersion(formatVersion)) {
    throw invalidArgument(
      `Invalid Iceberg format version: ` +
        `${statement.properties?.['format-version']}`,
    );
  }
  const fields = statement.columns.map((field) =>
    definitionField(field, next, formatVersion),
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
  const hasFile = fields.some(({ type }) => containsFile(type));
  if (formatVersion < spatialFormatVersion &&
    fields.some(({ type }) => containsSpatial(type))) {
    throw invalidArgument('Spatial columns require Iceberg format version 3');
  }
  if (formatVersion < fileAndConstraintsFormatVersion && hasFile) {
    throw invalidArgument('FILE columns require Iceberg format version 4');
  }
  if (
    formatVersion < fileAndConstraintsFormatVersion &&
    statement.constraints?.length
  ) {
    throw invalidArgument('Table constraints require Iceberg format version 4');
  }
  const primaryKeyColumns = new Set<string>();
  for (const constraint of statement.constraints ?? []) {
    if (constraint.type === 'primary-key') {
      for (const column of constraint.columns) {
        primaryKeyColumns.add(identifierKey(column));
      }
    }
  }
  const schemaFields = fields.map((field) =>
    primaryKeyColumns.has(identifierKey(field.name))
      ? { ...field, required: true }
      : field,
  );
  const constraints = statement.constraints?.map((constraint) =>
    icebergTableConstraint(constraint, schemaFields),
  );
  const partitions = statement.partitions?.map((field, index) => ({
    ...partitionField(field, fields),
    'field-id': firstIcebergPartitionFieldId + index,
  }));
  return {
    schema: { type: 'struct', 'schema-id': 0, fields: schemaFields },
    ...(partitions && {
      partitionSpec: { 'spec-id': 0, fields: partitions },
    }),
    location: statement.location,
    properties: statement.properties,
    ...(constraints && { constraints }),
  };
}
