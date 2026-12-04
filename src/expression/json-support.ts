import { invalidArgument } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import type { DataType, Statement } from '../parser/ast.ts';
import { parseSql } from '../parser/parse.ts';
import type { IcebergField, IcebergFieldType } from '../table-source/source.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import {
  jsonPathArrayWildcard,
} from '../values/variant-path.ts';
import type {
  JsonObjectPathSegment,
  VariantPathSegment,
} from '../values/variant-path.ts';
import {
  binary,
  decimal,
  formatDecimal,
  isDate,
  isDecimal,
  isList,
  isMap,
  isStruct,
  isTimestamp,
  sqlString,
  time,
  valueType,
} from '../values/values.ts';
import { orderedStruct } from '../values/struct-order.ts';
import { structFieldOrder } from '../values/struct-field-order.ts';
import { cast, castType } from './expression-cast.ts';
import {
  decodeVariantValue,
  encodeJsonVariant,
  parseJsonDocument,
  jsonDecimalParts,
} from '../values/variant.ts';
import { isJsonRecord, stringifyJsonDocument } from './json-document.ts';
export { stringifyJsonDocument } from './json-document.ts';

export interface ParsedJsonSchema {
  readonly dataType: DataType;
  readonly sqlType: SqlType;
  readonly fieldType: IcebergFieldType;
}

const schemaCache = new Map<string, ParsedJsonSchema>();
const typeCache = new Map<string, ParsedJsonSchema>();

function selectCastType(statement: Statement): DataType | undefined {
  if (statement.type !== 'select' || statement.columns.length !== 1) {return;}
  const expression = requireValue(
    statement.columns[0],
    'Missing data type expression',
  ).expr;
  return expression.type === 'cast' ? expression.to : undefined;
}

function parseDataType(value: string): DataType {
  const statement = parseSql(`SELECT CAST(NULL AS ${value})`);
  const type = selectCastType(statement);
  if (!type) {throw invalidArgument('Expected a SQL data type');}
  return type;
}

const simpleFieldTypes: Partial<Record<string, IcebergFieldType>> = {
  int: 'int',
  integer: 'int',
  smallint: 'int',
  tinyint: 'int',
  bigint: 'long',
  'double precision': 'double',
  real: 'float',
  text: 'string',
  varchar: 'string',
  char: 'string',
  uuid: 'uuid',
};

const modifierFieldTypes = new Set([
  'timestamp', 'timestamptz', 'time', 'date', 'boolean', 'binary',
  'variant', 'float', 'double', 'decimal', 'string',
]);

function primitiveFieldType(dataType: DataType): IcebergFieldType | undefined {
  const simple = simpleFieldTypes[dataType.name];
  if (simple) {
    return simple;
  }
  if (dataType.name === 'numeric') {
    return dataType.modifiers?.length
      ? `decimal(${dataType.modifiers.join(',')})`
      : 'decimal';
  }
  if (modifierFieldTypes.has(dataType.name)) {
    return dataType.modifiers?.length
      ? `${dataType.name}(${dataType.modifiers.join(',')})`
      : dataType.name;
  }
}

function fieldType(dataType: DataType): IcebergFieldType {
  if (dataType.name === 'struct') {
    return {
      type: 'struct',
      fields: (dataType.fields ?? []).map((field): IcebergField => ({
        name: field.name,
        type: fieldType(field.dataType),
        required: field.required,
      })),
    };
  }
  if (dataType.name === 'array' || dataType.name === 'list') {
    return {
      type: 'list',
      element: fieldType(
        requireValue(dataType.element, 'Missing list element type'),
      ),
      'element-required': false,
    };
  }
  if (dataType.name === 'map') {
    const entries = requireValue(dataType.entries, 'Missing map entry types');
    const key = requireValue(entries[0], 'Missing map key type');
    const value = requireValue(entries[1], 'Missing map value type');
    return {
      type: 'map',
      key: fieldType(key),
      value: fieldType(value),
      'value-required': false,
    };
  }
  const primitive = primitiveFieldType(dataType);
  if (primitive) {
    return primitive;
  }
  throw invalidArgument(`Unsupported JSON schema type: ${dataType.name}`);
}

function sqlType(dataType: DataType): SqlType {
  switch (dataType.name) {
    case 'struct':
      return 'struct';
    case 'array':
    case 'list':
      return 'list';
    case 'map':
      return 'map';
    case 'smallint':
    case 'tinyint':
    case 'int':
    case 'integer':
      return 'integer';
    case 'bigint':
      return 'bigint';
    case 'float':
    case 'real':
    case 'double':
    case 'double precision':
      return 'double';
    case 'numeric':
      return 'decimal';
    case 'text':
    case 'varchar':
    case 'char':
      return 'string';
    case 'uuid':
      return 'string';
    case 'variant':
      return 'variant';
    case 'time':
      return 'time';
    case 'binary':
      return 'binary';
    default:
      return castType(dataType.name);
  }
}

function parsedSchema(dataType: DataType): ParsedJsonSchema {
  return {
    dataType,
    sqlType: sqlType(dataType),
    fieldType: fieldType(dataType),
  };
}

export function parseJsonSchema(schema: string): ParsedJsonSchema {
  const cached = schemaCache.get(schema);
  if (cached) {return cached;}
  let dataType: DataType;
  try {
    if (/^(struct|array|list|map)\s*</i.test(schema.trim())) {
      dataType = parseDataType(schema);
    } else {
      const statement = parseSql(
        `CREATE TABLE _json_schema (${schema})`,
      );
      if (statement.type !== 'create-table') {
        throw invalidArgument('Expected a CREATE TABLE schema');
      }
      dataType = { name: 'struct', fields: statement.columns };
    }
    const parsed = parsedSchema(dataType);
    schemaCache.set(schema, parsed);
    return parsed;
  } catch (error) {
    throw invalidArgument('Invalid FROM_JSON schema', { cause: error });
  }
}

export function parseJsonType(type: string): ParsedJsonSchema {
  const cached = typeCache.get(type);
  if (cached) {return cached;}
  try {
    const parsed = parsedSchema(parseDataType(type));
    typeCache.set(type, parsed);
    return parsed;
  } catch (error) {
    throw invalidArgument(`Unsupported VARIANT target type: ${type}`, {
      cause: error,
    });
  }
}

function decodeBase64(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[\da-z+/]*={0,2}$/i.test(normalized)) {
    throw invalidArgument('Invalid base64 JSON value');
  }
  const content = normalized.replace(/=+$/, '');
  const alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const character of content) {
    const digit = alphabet.indexOf(character);
    buffer = (buffer << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 255);
    }
  }
  if (bits >= 6 || (bits && (buffer & ((1 << bits) - 1)) !== 0)) {
    throw invalidArgument('Invalid base64 JSON value');
  }
  return Uint8Array.from(bytes);
}

function asSqlValue(value: unknown): SqlValue {
  if (
    value === null || typeof value === 'string' || typeof value === 'boolean' ||
    typeof value === 'number' || typeof value === 'bigint'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return { kind: 'list', elements: value.map(asSqlValue) };
  }
  const parsedDecimal = jsonDecimalParts(value);
  if (parsedDecimal) {
    return decimal(parsedDecimal.unscaled, parsedDecimal.scale);
  }
  if (isJsonRecord(value)) {
    return orderedStruct(
      Object.entries(value).map(([name, entry]) => [name, asSqlValue(entry)]),
    );
  }
  throw invalidArgument('Unsupported JSON value');
}

function jsonStructToSql(value: unknown, dataType: DataType): SqlValue {
  if (!isJsonRecord(value)) {return null;}
  const fields = dataType.fields ?? [];
  return orderedStruct(fields.map((field) => [
    field.name,
    jsonToSql(value[field.name], field.dataType),
  ]));
}

function jsonArrayToSql(value: unknown, dataType: DataType): SqlValue {
  const elementType = dataType.element;
  if (!Array.isArray(value) || !elementType) {return null;}
  const elements: readonly unknown[] = value;
  return {
    kind: 'list',
    elements: elements.map((entry) => jsonToSql(entry, elementType)),
  };
}

function jsonMapToSql(value: unknown, dataType: DataType): SqlValue {
  if (!isJsonRecord(value)) {return null;}
  const [keyType, valueType] = dataType.entries ?? [];
  if (!keyType || !valueType) {return null;}
  return {
    kind: 'map',
    entries: Object.entries(value).map(([key, entry]) => [
      jsonToSql(key, keyType),
      jsonToSql(entry, valueType),
    ]),
  };
}

function jsonScalarToSql(value: unknown, dataType: DataType): SqlValue {
  const target = sqlType(dataType);
  if (target === 'variant') {
    try {
      return encodeJsonVariant(stringifyJsonDocument(value));
    } catch {
      return null;
    }
  }
  if (target === 'binary' && typeof value === 'string') {
    try {
      return binary(decodeBase64(value));
    } catch {
      return null;
    }
  }
  if (dataType.name === 'uuid' && typeof value === 'string') {
    return value.toLowerCase();
  }
  if (target === 'time' && typeof value === 'string') {
    const match = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/.exec(value);
    if (!match) {return null;}
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    const second = Number(match[3]);
    if (hour > 23 || minute > 59 || second > 59) {return null;}
    const fraction = BigInt((match[4] ?? '').padEnd(6, '0'));
    return time(
      BigInt(hour * 3600 + minute * 60 + second) * 1_000_000n + fraction,
    );
  }
  try {
    const input = asSqlValue(value);
    return cast(dataType, input, valueType(input));
  } catch {
    return null;
  }
}

function jsonToSql(value: unknown, dataType: DataType): SqlValue {
  if (value === null) {return null;}
  if (dataType.name === 'struct') {
    return jsonStructToSql(value, dataType);
  }
  if (dataType.name === 'array' || dataType.name === 'list') {
    return jsonArrayToSql(value, dataType);
  }
  if (dataType.name === 'map') {
    return jsonMapToSql(value, dataType);
  }
  return jsonScalarToSql(value, dataType);
}

export function fromJsonValue(
  value: unknown,
  schema: ParsedJsonSchema,
): SqlValue {
  return jsonToSql(value, schema.dataType);
}

function childType(
  type: IcebergFieldType | undefined,
  name: string,
): IcebergFieldType | undefined {
  if (!type || typeof type === 'string') {return;}
  if (type.type === 'struct' && 'fields' in type) {
    return type.fields.find((field) => field.name === name)?.type;
  }
  if (type.type === 'list' && 'element' in type) {return type.element;}
  if (type.type === 'map' && 'value' in type) {return type.value;}
}

function base64(bytes: Uint8Array): string {
  const alphabet =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let result = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = requireValue(bytes[index], 'Missing JSON byte');
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    const triple = (first << 16) | ((second ?? 0) << 8) | (third ?? 0);
    result += requireValue(
      alphabet[(triple >>> 18) & 63], 'Missing base64 alphabet character',
    ) + requireValue(
      alphabet[(triple >>> 12) & 63], 'Missing base64 alphabet character',
    ) + (second === undefined
      ? '='
      : requireValue(
        alphabet[(triple >>> 6) & 63], 'Missing base64 alphabet character',
      )) + (third === undefined
      ? '='
      : requireValue(
        alphabet[triple & 63], 'Missing base64 alphabet character',
      ));
  }
  return result;
}

function jsonString(value: SqlValue, type?: IcebergFieldType): string {
  if (value === null) {return 'null';}
  if (typeof value === 'string') {return JSON.stringify(value);}
  if (typeof value === 'boolean') {return value ? 'true' : 'false';}
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'null';
  }
  if (typeof value === 'bigint') {return value.toString();}
  if (isDecimal(value)) {return formatDecimal(value);}
  if (isDate(value) || isTimestamp(value) || value.kind === 'time') {
    return JSON.stringify(sqlString(value));
  }
  if (value.kind === 'binary') {return JSON.stringify(base64(value.bytes));}
  if (value.kind === 'variant') {
    return jsonString(decodeVariantValue(value));
  }
  if (isStruct(value)) {
    const names = structFieldOrder(value);
    return '{' + names.map((name) =>
      `${JSON.stringify(name)}:${jsonString(
        value.fields[name] ?? null,
        childType(type, name),
      )}`,
    ).join(',') + '}';
  }
  if (isList(value)) {
    const itemType = childType(type, 'element');
    return '[' + value.elements.map((entry) =>
      jsonString(entry, itemType),
    ).join(',') + ']';
  }
  if (isMap(value)) {
    const itemType = childType(type, 'value');
    return '{' + value.entries.map(([key, entry]) =>
      `${JSON.stringify(key === null ? 'null' : sqlString(key))}:` +
        jsonString(entry, itemType),
    ).join(',') + '}';
  }
  throw invalidArgument('TO_JSON expects a struct, array, map, or VARIANT');
}

export function toJson(
  value: SqlValue,
  type?: IcebergFieldType,
): string | null {
  if (value === null) {return null;}
  return jsonString(value, type);
}

function jsonChild(value: unknown, segment: string | number): unknown {
  if (typeof segment === 'number') {
    return Array.isArray(value) ? value[segment] : undefined;
  }
  return isJsonRecord(value) && Object.prototype.hasOwnProperty.call(
    value, segment,
  )
    ? value[segment]
    : undefined;
}

export function getJsonPath(
  value: unknown,
  path: readonly VariantPathSegment[],
): unknown {
  let current = value;
  for (const segment of path) {
    current = jsonChild(current, segment);
    if (current === undefined) {return undefined;}
  }
  return current;
}

function getJsonPathMatches(
  value: unknown,
  path: readonly JsonObjectPathSegment[],
): unknown[] {
  let current = [value];
  for (const segment of path) {
    const next: unknown[] = [];
    for (const item of current) {
      if (segment === jsonPathArrayWildcard) {
        if (Array.isArray(item)) {
          const elements: unknown[] = item.map(
            (element: unknown) => element,
          );
          next.push(...elements);
        }
      } else if (typeof segment === 'number' || typeof segment === 'string') {
        const child = jsonChild(item, segment);
        if (child !== undefined) {
          next.push(child);
        }
      }
    }
    current = next;
    if (current.length === 0) {
      return current;
    }
  }
  return current;
}

export function getJsonObject(
  value: string,
  path: readonly JsonObjectPathSegment[],
): string | null {
  try {
    const json = parseJsonDocument(value);
    if (path.includes(jsonPathArrayWildcard)) {
      const matches = getJsonPathMatches(json, path);
      return matches.length === 0 ? null : stringifyJsonDocument(matches);
    }
    const variantPath = path.filter(
      (segment): segment is VariantPathSegment =>
        segment !== jsonPathArrayWildcard,
    );
    const result = getJsonPath(json, variantPath);
    if (result === undefined || result === null) {return null;}
    if (typeof result === 'string') {return result;}
    return stringifyJsonDocument(result);
  } catch {
    return null;
  }
}
