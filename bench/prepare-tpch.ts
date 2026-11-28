import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

interface Column {
  column_name: string;
  column_type: string;
  null: 'YES' | 'NO';
  distinctValues?: number;
}

interface Query {
  query_nr: number;
  query: string;
}

interface Table {
  name: string;
  file: string;
  count: number;
  columns: Column[];
}

const [directory = '.benchmark/sf1', ...extra] = process.argv.slice(2);
if (extra.length) throw new Error('Usage: npm run tpch:prepare -- [fixture directory]');
const scale = 1;

const target = resolve(directory);
const database = join(target, 'reference.duckdb');
const duckdb = process.env.DUCKDB_BIN ?? 'duckdb';
const names = ['region', 'nation', 'supplier', 'part', 'partsupp', 'customer', 'orders', 'lineitem'];
const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;
const execute = (sql: string) => execFileSync(duckdb, ['-json', database], {
  input: sql,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
  stdio: ['pipe', 'pipe', 'inherit'],
});
const query = <T>(sql: string): T[] => JSON.parse(execute(sql).trim() || '[]');

mkdirSync(target, { recursive: true });
const manifest = join(target, 'fixture.json');
if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).scale !== scale) {
  throw new Error('Existing fixture belongs to a different scale factor');
}
if (!existsSync(database)) {
  execute(`INSTALL tpch; LOAD tpch; CALL dbgen(sf = ${scale});`);
}

const tables: Table[] = [];
for (const name of names) {
  const columns = query<Column>(`DESCRIBE ${name};`);
  const [{ count }] = query<{ count: number }>(`SELECT count(*) AS count FROM ${name};`);
  const integerColumns = columns.filter(({ column_type }) => column_type === 'INTEGER' || column_type === 'BIGINT');
  if (integerColumns.length) {
    const statistics = integerColumns.map(({ column_name }) => `approx_count_distinct(${column_name}) AS ${column_name}`);
    const [distinct] = query<Record<string, number>>(`SELECT ${statistics.join(', ')} FROM ${name};`);
    for (const column of integerColumns) column.distinctValues = distinct[column.column_name];
  }
  const file = join(target, `${name}.parquet`);
  const fields = columns.map(({ column_name }, index) => `${column_name}: ${index + 1}`);
  if (!existsSync(file)) {
    execute(`COPY ${name} TO ${sqlString(file)} (FORMAT PARQUET, FIELD_IDS {${fields.join(', ')}}, ROW_GROUP_SIZE 32768);`);
  }
  tables.push({ name, file, count, columns });
  console.log(`${name}: ${count.toLocaleString('en-US')} rows`);
}

const queries = query<Query>('LOAD tpch; SELECT query_nr, query FROM tpch_queries() ORDER BY query_nr;');
if (queries.length !== 22 || queries.some(({ query_nr }, index) => query_nr !== index + 1)) {
  throw new Error('The reference generator must return TPC-H query IDs 1 through 22');
}
for (const { query_nr, query: sql } of queries) {
  const id = String(query_nr).padStart(2, '0');
  writeFileSync(join(target, `q${id}.sql`), sql);
  writeFileSync(join(target, `q${id}.json`), execute(sql).trim() || '[]');
}
writeFileSync(manifest, JSON.stringify({ scale, tables }, null, 2) + '\n');
console.log(`Prepared ${queries.length} queries and reference results at SF${scale}`);
