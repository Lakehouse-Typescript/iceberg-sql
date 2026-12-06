import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  IcebergField,
  IcebergFieldType,
  IcebergScanTable,
} from '../../src/index.ts';

export function parseJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  return value;
}

export async function loadJson<Value>(
  path: string,
  isValue: (value: unknown) => value is Value,
  message: string,
): Promise<Value> {
  const value = parseJson(await readFile(path, 'utf8'));
  assert(isValue(value), message);
  return value;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value)
  );
}

export function isList(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

export function isNumber(value: unknown): value is number {
  return typeof value === 'number';
}

export function isString(value: unknown): value is string {
  return typeof value === 'string';
}

export function parseRows<T>(
  text: string,
  isRow: (value: unknown) => value is T,
): T[] {
  const value = parseJson(text);
  if (!isList(value) || !value.every(isRow)) {
    throw new Error('Unexpected reference query result');
  }
  return value;
}

export function isDuckColumn(value: unknown): value is DuckColumn {
  return (
    isRecord(value) &&
    isString(value.column_name) &&
    isString(value.column_type) &&
    (value.null === 'YES' || value.null === 'NO') &&
    (value.distinctValues === undefined || isNumber(value.distinctValues))
  );
}

export interface DuckColumn {
  column_name: string;
  column_type: string;
  null: 'YES' | 'NO';
  distinctValues?: number;
}

export interface FixtureTable {
  name: string;
  file: string;
  count: number;
  columns: DuckColumn[];
}

export function isDuckQuery(
  value: unknown,
): value is { query_nr: number; query: string } {
  return (
    isRecord(value) && isNumber(value.query_nr) && isString(value.query)
  );
}

interface Fixture {
  workload?: 'tpcds';
  scale: number;
  tables: FixtureTable[];
}

export function isFixture(value: unknown): value is Fixture {
  return (
    isRecord(value) &&
    (value.workload === undefined || value.workload === 'tpcds') &&
    isNumber(value.scale) &&
    isList(value.tables) &&
    value.tables.every(
      (table) =>
        isRecord(table) &&
        isString(table.name) &&
        isString(table.file) &&
        isNumber(table.count) &&
        isList(table.columns) &&
        table.columns.every(isDuckColumn),
    )
  );
}

function isFieldType(value: unknown): value is IcebergFieldType {
  if (isString(value)) {
    return true;
  }
  if (!isRecord(value) || !isString(value.type)) {
    return false;
  }
  switch (value.type) {
    case 'struct':
      return isList(value.fields) && value.fields.every(isField);
    case 'list':
      return (
        isFieldType(value.element) &&
        (value['element-required'] === undefined ||
          typeof value['element-required'] === 'boolean')
      );
    case 'map':
      return (
        isFieldType(value.key) &&
        isFieldType(value.value) &&
        (value['value-required'] === undefined ||
          typeof value['value-required'] === 'boolean')
      );
    default:
      return true;
  }
}

function isField(value: unknown): value is IcebergField {
  return (
    isRecord(value) &&
    isString(value.name) &&
    isFieldType(value.type) &&
    (value.id === undefined || isNumber(value.id)) &&
    (value.required === undefined || typeof value.required === 'boolean') &&
    (value.distinctValues === undefined || isNumber(value.distinctValues))
  );
}

export interface RegisteredTable {
  name: string;
  count: number;
  fields: IcebergField[];
  metadataLocation: string;
}

interface RegisteredFixture {
  workload?: 'tpcds';
  scale: number;
  tables: RegisteredTable[];
}

export function isRegisteredTable(value: unknown): value is RegisteredTable {
  return (
    isRecord(value) &&
    isString(value.name) &&
    isNumber(value.count) &&
    isList(value.fields) &&
    value.fields.every(isField) &&
    isString(value.metadataLocation)
  );
}

export function isRegisteredFixture(
  value: unknown,
): value is RegisteredFixture {
  return (
    isRecord(value) &&
    (value.workload === undefined || value.workload === 'tpcds') &&
    isNumber(value.scale) &&
    isList(value.tables) &&
    value.tables.every(isRegisteredTable)
  );
}

export async function loadTableModule(): Promise<unknown> {
  const path = process.env.ICEBERG_TABLE_MODULE;
  const value: unknown = await import(
    path ? pathToFileURL(resolve(path)).href : 'iceberg-typescript/table'
  );
  return value;
}

interface IcebergTableApi {
  fromMetadata(location: string): Promise<IcebergScanTable>;
}

function isTableApi(value: unknown): value is IcebergTableApi {
  return (
    typeof value === 'function' &&
    'fromMetadata' in value &&
    typeof value.fromMetadata === 'function'
  );
}

export async function loadIcebergTable(): Promise<IcebergTableApi> {
  const module = await loadTableModule();
  assert(isRecord(module) && isTableApi(module.IcebergTable));
  return module.IcebergTable;
}
