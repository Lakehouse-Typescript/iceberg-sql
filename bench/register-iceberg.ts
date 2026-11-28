import { access, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface DuckColumn {
  column_name: string;
  column_type: string;
  null: 'YES' | 'NO';
  distinctValues?: number;
}

interface Fixture {
  scale: number;
  tables: { name: string; file: string; count: number; columns: DuckColumn[] }[];
}

const target = resolve(process.argv[2] ?? '.benchmark/sf1');
const fixture: Fixture = JSON.parse(await readFile(join(target, 'fixture.json'), 'utf8'));
const modulePath = process.env.ICEBERG_TABLE_MODULE;
const { LocalTable } = await import(modulePath
  ? pathToFileURL(resolve(modulePath)).href
  : 'iceberg-typescript/table');

function icebergType(type: string): string {
  const types: Record<string, string> = { BIGINT: 'long', INTEGER: 'int', DATE: 'date', VARCHAR: 'string' };
  if (type in types) return types[type];
  if (/^DECIMAL\(\d+,\d+\)$/i.test(type)) return type.toLowerCase();
  throw new Error(`Unsupported fixture type: ${type}`);
}

const tables = [];
for (const source of fixture.tables) {
  const fields = source.columns.map((column, index) => ({
    id: index + 1,
    name: column.column_name,
    type: icebergType(column.column_type),
    required: column.null === 'NO',
  }));
  const directory = join(target, 'iceberg', source.name);
  const exists = await access(join(directory, 'metadata', 'version-hint.text')).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
  const table = exists
    ? await LocalTable.open(directory)
    : await LocalTable.create(directory, { type: 'struct', 'schema-id': 0, fields }, { formatVersion: 2 });
  const count = exists ? await table.countRows() : 0n;
  if (count !== 0n && count !== BigInt(source.count)) {
    throw new Error(`${source.name}: existing Iceberg snapshot has an unexpected row count`);
  }
  let snapshot = table;
  if (count === 0n) {
    const file = await table.describeDataFile(source.file);
    if (BigInt(file.recordCount) !== BigInt(source.count)) {
      throw new Error(`${source.name}: Parquet row count differs from the reference`);
    }
    snapshot = await table.appendFiles([file]);
  }
  tables.push({
    name: source.name,
    count: source.count,
    fields: fields.map((field, index) => ({ ...field, distinctValues: source.columns[index].distinctValues })),
    metadataLocation: snapshot.metadataLocation,
  });
  console.log(`${source.name}: committed Iceberg snapshot`);
}

await writeFile(join(target, 'iceberg.json'), JSON.stringify({ scale: fixture.scale, tables }, null, 2) + '\n');
