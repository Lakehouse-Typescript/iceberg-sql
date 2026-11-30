import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  isDuckColumn,
  isDuckQuery,
  isFixture,
  isRecord,
  parseJson,
  parseRows,
} from '../common/fixture-data.ts';
import type { FixtureTable } from '../common/fixture-data.ts';

const [directory = '.benchmark/sf1', ...extra] = process.argv.slice(2);
if (extra.length) {
  throw new Error('Usage: npm run tpch:prepare -- [fixture directory]');
}
const scale = 1;

const target = resolve(directory);
const database = join(target, 'reference.duckdb');
const duckdb = process.env.DUCKDB_BIN ?? 'duckdb';
const names = [
  'region',
  'nation',
  'supplier',
  'part',
  'partsupp',
  'customer',
  'orders',
  'lineitem',
];
const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;
const execute = (sql: string) =>
  execFileSync(duckdb, ['-json', database], {
    input: sql,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
const query = <T>(sql: string, isRow: (value: unknown) => value is T): T[] =>
  parseRows(execute(sql).trim() || '[]', isRow);

mkdirSync(target, { recursive: true });
const manifest = join(target, 'fixture.json');
if (existsSync(manifest)) {
  const fixture = parseJson(readFileSync(manifest, 'utf8'));
  if (!isFixture(fixture) || fixture.scale !== scale) {
    throw new Error('Existing fixture belongs to a different scale factor');
  }
}
if (!existsSync(database)) {
  execute(`INSTALL tpch; LOAD tpch; CALL dbgen(sf = ${scale});`);
}

const tables: FixtureTable[] = [];
for (const name of names) {
  const columns = query(`DESCRIBE ${name};`, isDuckColumn);
  const [total] = query(`SELECT count(*) AS count FROM ${name};`, isRecord);
  const count = total?.count;
  assert(typeof count === 'number', `Missing row count for ${name}`);
  const integerColumns = columns.filter(
    ({ column_type: columnType }) =>
      columnType === 'INTEGER' || columnType === 'BIGINT',
  );
  if (integerColumns.length) {
    const statistics = integerColumns.map(
      ({ column_name: columnName }) =>
        `approx_count_distinct(${columnName}) AS ${columnName}`,
    );
    const [distinct] = query(
      `SELECT ${statistics.join(', ')} FROM ${name};`,
      isRecord,
    );
    for (const column of integerColumns) {
      const values = distinct?.[column.column_name];
      if (typeof values === 'number') {
        column.distinctValues = values;
      }
    }
  }
  const file = join(target, `${name}.parquet`);
  const fields = columns.map(
    ({ column_name: columnName }, index) => `${columnName}: ${index + 1}`,
  );
  if (!existsSync(file)) {
    execute(
      'COPY ' +
        `${name}` +
        ' TO ' +
        `${sqlString(file)}` +
        ' (FORMAT PARQUET, FIELD_IDS {' +
        `${fields.join(', ')}` +
        '}, ROW_GROUP_SIZE 32768);',
    );
  }
  tables.push({ name, file, count, columns });
  console.log(`${name}: ${count.toLocaleString('en-US')} rows`);
}

const queries = query(
  'LOAD tpch; SELECT query_nr, query FROM tpch_queries() ORDER BY query_nr;',
  isDuckQuery,
);
if (
  queries.length !== 22 ||
  queries.some(
    ({ query_nr: queryNumber }, index) => queryNumber !== index + 1,
  )
) {
  throw new Error(
    'The reference generator must return TPC-H query IDs 1 through 22',
  );
}
for (const { query_nr: queryNumber, query: sql } of queries) {
  const id = String(queryNumber).padStart(2, '0');
  writeFileSync(join(target, `q${id}.sql`), sql);
  writeFileSync(join(target, `q${id}.json`), execute(sql).trim() || '[]');
}
writeFileSync(manifest, JSON.stringify({ scale, tables }, null, 2) + '\n');
console.log(
  `Prepared ${queries.length} queries and reference results at SF${scale}`,
);
