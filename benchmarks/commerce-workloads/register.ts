import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { IcebergField } from '../../src/index.ts';
import { isDuckColumn, isRecord, parseJson } from '../common/fixture-data.ts';
import type { DuckColumn, RegisteredTable } from '../common/fixture-data.ts';

interface SourceFile {
  file: string;
  count: number;
}

interface SourceTable {
  name: string;
  count: number;
  columns: DuckColumn[];
  partitionColumn?: string;
  files: SourceFile[];
}

interface SourceFixture {
  seed: number;
  scale: number;
  tables: SourceTable[];
}

interface DataFile {
  path: string;
  format: string;
  recordCount: number | bigint;
  fileSize: number | bigint;
  partition: Record<string, unknown>;
}

interface WritableTable {
  readonly metadataLocation: string;
  countRows(): Promise<bigint>;
  describeDataFile(path: string): Promise<DataFile>;
  appendFiles(files: readonly DataFile[]): Promise<WritableTable>;
}

interface LocalTableApi {
  open(path: string): Promise<WritableTable>;
  create(
    path: string,
    schema: { type: 'struct'; 'schema-id': number; fields: IcebergField[] },
    options: CreateOptions,
  ): Promise<WritableTable>;
}

interface PartitionSpec {
  'spec-id': 0;
  fields: {
    'field-id': number;
    'source-id': number;
    transform: 'month';
    name: string;
  }[];
}

interface CreateOptions {
  formatVersion: 2;
  partitionSpec?: PartitionSpec;
}

interface LocalTableModule {
  LocalTable: LocalTableApi;
}

function isLocalTableApi(value: unknown): value is LocalTableApi {
  return (
    ((typeof value === 'object' && value !== null) ||
      typeof value === 'function') &&
    'open' in value && typeof value.open === 'function' &&
    'create' in value && typeof value.create === 'function'
  );
}

function isLocalTableModule(value: unknown): value is LocalTableModule {
  return isRecord(value) && isLocalTableApi(value.LocalTable);
}

function isSourceFile(value: unknown): value is SourceFile {
  return (
    isRecord(value) && typeof value.file === 'string' &&
    typeof value.count === 'number'
  );
}

function isSourceTable(value: unknown): value is SourceTable {
  return (
    isRecord(value) && typeof value.name === 'string' &&
    typeof value.count === 'number' && Array.isArray(value.columns) &&
    value.columns.every(isDuckColumn) &&
    (value.partitionColumn === undefined ||
      typeof value.partitionColumn === 'string') &&
    Array.isArray(value.files) &&
    value.files.every(isSourceFile)
  );
}

function isSourceFixture(value: unknown): value is SourceFixture {
  return (
    isRecord(value) && typeof value.seed === 'number' &&
    typeof value.scale === 'number' && Array.isArray(value.tables) &&
    value.tables.every(isSourceTable)
  );
}

function icebergType(type: string): string {
  const types: Record<string, string> = {
    BIGINT: 'long',
    INTEGER: 'int',
    DATE: 'date',
    VARCHAR: 'string',
    BOOLEAN: 'boolean',
  };
  const primitive = types[type];
  if (primitive !== undefined) {
    return primitive;
  }
  if (/^DECIMAL\(\d+,\d+\)$/i.test(type)) {
    return type.toLowerCase();
  }
  throw new Error(`Unsupported generated column type: ${type}`);
}

const [directory, ...extra] = process.argv.slice(2);
if (extra.length) {
  throw new Error('Usage: register.ts [generated fixture directory]');
}
const target = resolve(directory ?? '.benchmark/commerce-ops-v1');
const fixture: unknown = parseJson(
  await readFile(join(target, 'fixture.json'), 'utf8'),
);
assert(
  isSourceFixture(fixture),
  'Expected a generated commerce operations fixture',
);
const source = fixture;
const moduleName = 'iceberg-typescript/table';
const module: unknown = await import(moduleName);
assert(isLocalTableModule(module));
const { LocalTable } = module;
const registered: RegisteredTable[] = [];

for (const tableSource of source.tables) {
  const fields = tableSource.columns.map((column, index) => ({
    id: index + 1,
    name: column.column_name,
    type: icebergType(column.column_type),
    required: column.null === 'NO',
    ...(column.distinctValues !== undefined && {
      distinctValues: column.distinctValues,
    }),
  }));
  const schema: {
    type: 'struct';
    'schema-id': number;
    fields: IcebergField[];
  } = { type: 'struct', 'schema-id': 0, fields };
  const partitionField = tableSource.partitionColumn
    ? fields.find(({ name }) => name === tableSource.partitionColumn)
    : undefined;
  assert(
    !tableSource.partitionColumn || partitionField,
    `${tableSource.name}: missing partition column`,
  );
  const partitionSpec: PartitionSpec | undefined = partitionField
    ? {
        'spec-id': 0,
        fields: [{
          'field-id': 1000,
          'source-id': partitionField.id,
          transform: 'month',
          name: `${partitionField.name}_month`,
        }],
      }
    : undefined;
  const path = join(target, 'iceberg', tableSource.name);
  const tableExists = await readFile(
    join(path, 'metadata', 'version-hint.text'),
    'utf8',
  ).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return false;
    }
    if (error.code === 'ENOTDIR') {
      return false;
    }
    throw error;
  });
  const table = tableExists
    ? await LocalTable.open(path)
    : await LocalTable.create(path, schema, {
        formatVersion: 2,
        ...(partitionSpec && { partitionSpec }),
      });
  const currentCount = await table.countRows();
  if (currentCount !== 0n && currentCount !== BigInt(tableSource.count)) {
    throw new Error(
      `${tableSource.name}: existing snapshot has a different row count`,
    );
  }
  let snapshot = table;
  if (currentCount === 0n) {
    const files: DataFile[] = [];
    for (const item of tableSource.files) {
      const file = await table.describeDataFile(item.file);
      assert.equal(
        BigInt(file.recordCount), BigInt(item.count),
        `${tableSource.name}: Parquet row count`,
      );
      files.push(file);
    }
    snapshot = await table.appendFiles(files);
  }
  registered.push({
    name: tableSource.name,
    count: tableSource.count,
    fields,
    metadataLocation: snapshot.metadataLocation,
  });
  console.log(
    `${tableSource.name}: registered ` +
      `${tableSource.count.toLocaleString()} rows`,
  );
}

await writeFile(
  join(target, 'iceberg.json'),
  JSON.stringify({
    workload: 'commerce-operations',
    scale: source.scale,
    seed: source.seed,
    tables: registered,
  }, null, 2) + '\n',
);
