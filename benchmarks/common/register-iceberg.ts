import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { IcebergField } from '../../src/index.ts';
import {
  isFixture,
  isList,
  isRecord,
  loadTableModule,
  parseJson,
} from './fixture-data.ts';
import type { FixtureTable, RegisteredTable } from './fixture-data.ts';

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
    options: { formatVersion: 2 },
  ): Promise<WritableTable>;
}

function isLocalTableApi(value: unknown): value is LocalTableApi {
  return (
    typeof value === 'function' &&
    'open' in value &&
    typeof value.open === 'function' &&
    'create' in value &&
    typeof value.create === 'function'
  );
}

const args = process.argv.slice(2);
const tpcds = args[0] === '--tpcds';
const [directory, ...extra] = tpcds ? args.slice(1) : args;
if (extra.length) {
  throw new Error(
    'Usage: register-iceberg.ts [--tpcds] [fixture directory]',
  );
}
const target = resolve(
  directory ?? (tpcds ? '.benchmark/tpcds-sf1' : '.benchmark/sf1'),
);
const fixture = parseJson(
  await readFile(join(target, 'fixture.json'), 'utf8'),
);
assert(isFixture(fixture), 'Expected a DuckDB benchmark fixture');
if (tpcds && fixture.workload !== 'tpcds') {
  throw new Error('Expected a TPC-DS fixture');
}
const module = await loadTableModule();
assert(isRecord(module) && isLocalTableApi(module.LocalTable));
const { LocalTable } = module;

function icebergType(type: string): string {
  const types: Record<string, string> = {
    BIGINT: 'long',
    INTEGER: 'int',
    DATE: 'date',
    VARCHAR: 'string',
  };
  const primitive = Object.hasOwn(types, type) ? types[type] : undefined;
  if (primitive !== undefined) {
    return primitive;
  }
  if (/^DECIMAL\(\d+,\d+\)$/i.test(type)) {
    return type.toLowerCase();
  }
  throw new Error(`Unsupported fixture type: ${type}`);
}

async function verifiedParquet(
  source: FixtureTable,
  fields: readonly { id: number; name: string }[],
): Promise<DataFile> {
  const quote = `'${source.file.replaceAll("'", "''")}'`;
  const sql = `SELECT num_rows, (
    SELECT list(struct_pack(name := name, id := field_id) ORDER BY field_id)
    FROM parquet_schema(${quote}) WHERE field_id IS NOT NULL
  ) AS field_ids FROM parquet_file_metadata(${quote})`;
  const duckdb = process.env.DUCKDB_BIN ?? 'duckdb';
  const result = parseJson(
    execFileSync(duckdb, ['-json', '-c', sql], { encoding: 'utf8' }),
  );
  const footer = isList(result) ? result[0] : undefined;
  if (
    !isRecord(footer) ||
    footer.num_rows !== source.count ||
    !isList(footer.field_ids) ||
    footer.field_ids.length !== fields.length ||
    footer.field_ids.some((entry, index) => {
      const field = fields[index];
      return (
        !field ||
        !isRecord(entry) ||
        field.id !== entry.id ||
        field.name !== entry.name
      );
    })
  ) {
    throw new Error(
      `${source.name}: Parquet footer differs from the generated fixture`,
    );
  }
  const { size: fileSize } = await stat(source.file);
  return {
    path: source.file,
    format: 'PARQUET',
    recordCount: BigInt(source.count),
    fileSize,
    partition: {},
  };
}

const tables: RegisteredTable[] = [];
for (const source of fixture.tables) {
  const fields = source.columns.map((column, index) => ({
    id: index + 1,
    name: column.column_name,
    type: icebergType(column.column_type),
    required: column.null === 'NO',
  }));
  const directory = join(target, 'iceberg', source.name);
  const exists = await access(
    join(directory, 'metadata', 'version-hint.text'),
  ).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return false;
      }
      throw error;
    },
  );
  const table = exists
    ? await LocalTable.open(directory)
    : await LocalTable.create(
        directory,
        { type: 'struct', 'schema-id': 0, fields },
        { formatVersion: 2 },
      );
  const count = exists ? await table.countRows() : 0n;
  if (count !== 0n && count !== BigInt(source.count)) {
    throw new Error(
      `${source.name}: existing Iceberg snapshot has an unexpected row count`,
    );
  }
  let snapshot = table;
  if (count === 0n) {
    const file =
      fixture.workload === 'tpcds'
        ? await verifiedParquet(source, fields)
        : await table.describeDataFile(source.file);
    if (BigInt(file.recordCount) !== BigInt(source.count)) {
      throw new Error(
        `${source.name}: Parquet row count differs from the reference`,
      );
    }
    snapshot = await table.appendFiles([file]);
  }
  tables.push({
    name: source.name,
    count: source.count,
    fields: fields.map((field, index) => {
      const distinctValues = source.columns[index]?.distinctValues;
      return {
        ...field,
        ...(distinctValues !== undefined && { distinctValues }),
      };
    }),
    metadataLocation: snapshot.metadataLocation,
  });
  console.log(`${source.name}: committed Iceberg snapshot`);
}

await writeFile(
  join(target, 'iceberg.json'),
  JSON.stringify(
    { workload: fixture.workload, scale: fixture.scale, tables },
    null,
    2,
  ) + '\n',
);
