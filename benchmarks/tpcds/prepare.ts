import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkTpcdsScale, tpcdsQueryIds } from './workloads.ts';
import {
  isDuckColumn,
  isDuckQuery,
  isRecord,
  parseRows,
} from '../common/fixture-data.ts';
import { quoteSqlString } from '../common/format.ts';
import { quoteSqlIdentifier } from '../../src/shared/format.ts';

const [directory = '.benchmark/tpcds-sf1', ...requested] =
  process.argv.slice(2);
const ids = tpcdsQueryIds(requested);
const target = resolve(directory);
const database = join(target, 'reference.duckdb');
const duckdb = process.env.DUCKDB_BIN ?? 'duckdb';
const extension = process.env.DUCKDB_TPCDS_EXTENSION;
const load = extension
  ? `LOAD ${quoteSqlString(resolve(extension))};`
  : 'LOAD tpcds;';

function execute(sql: string, readOnly = true): string {
  const options = readOnly ? ['-readonly'] : [];
  return execFileSync(duckdb, [...options, '-json', database, '-c', sql], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function query<T>(sql: string, isRow: (value: unknown) => value is T): T[] {
  return parseRows(execute(sql).trim() || '[]', isRow);
}

mkdirSync(target, { recursive: true });
if (!extension) {
  execute(
    'SET custom_extension_repository = ' +
      "'https://extensions.duckdb.org'; INSTALL tpcds;",
    false,
  );
}
const ready =
  existsSync(database) &&
  query(
    `SELECT EXISTS(SELECT 1 FROM information_schema.tables
  WHERE table_schema = 'main' AND table_name = 'store_sales') AS ready`,
    isRecord,
  )[0]?.ready === true;
if (!ready) {
  execute(`${load} CALL dsdgen(sf = 1);`, false);
}

const tables = query(
  `SELECT table_name AS name FROM information_schema.tables
   WHERE table_schema = 'main' AND table_type = 'BASE TABLE'
   ORDER BY table_name`,
  isRecord,
).map(({ name }) => {
  assert(typeof name === 'string', 'Expected a TPC-DS table name');
  const [total] = query(
    `SELECT COUNT(*) AS count FROM ${quoteSqlIdentifier(name)}`,
    isRecord,
  );
  const count = total?.count;
  assert(typeof count === 'number', `Missing row count for ${name}`);
  return { name, count };
});
checkTpcdsScale(1, tables);
const fixture = tables.map(({ name, count }) => {
  const table = quoteSqlIdentifier(name);
  const columns = query(`DESCRIBE ${table}`, isDuckColumn);
  const integers = columns.filter(
    ({ column_type: columnType }) =>
      columnType === 'INTEGER' || columnType === 'BIGINT',
  );
  if (integers.length) {
    const stats = integers.map(({ column_name: columnName }) => {
      const field = quoteSqlIdentifier(columnName);
      return `approx_count_distinct(${field}) AS ${field}`;
    });
    const [values] = query(
      `SELECT ${stats.join(', ')} FROM ${table}`,
      isRecord,
    );
    for (const column of integers) {
      const distinct = values?.[column.column_name];
      if (typeof distinct === 'number') {
        column.distinctValues = distinct;
      }
    }
  }
  const file = join(target, `${name}.parquet`);
  const fields = columns.map(
    ({ column_name: columnName }, index) =>
      `${quoteSqlIdentifier(columnName)}: ${index + 1}`,
  );
  if (!existsSync(file)) {
    execute(
      'COPY ' +
        `${table}` +
        ' TO ' +
        `${quoteSqlString(file)}` +
        ' (FORMAT PARQUET, FIELD_IDS {' +
        `${fields.join(', ')}` +
        '}, ROW_GROUP_SIZE 32768);',
    );
  }
  console.log(`${name}: ${count.toLocaleString('en-US')} rows`);
  return { name, count, file, columns };
});

const queries = query(
  `${load} SELECT query_nr, query FROM tpcds_queries() ORDER BY query_nr;`,
  isDuckQuery,
);
assert.deepEqual(
  queries.map(({ query_nr: queryNumber }) => queryNumber),
  Array.from({ length: 99 }, (_, index) => index + 1),
);
for (const id of ids) {
  const name = `q${String(id).padStart(2, '0')}`;
  const reference = queries[id - 1];
  assert(reference, `Missing TPC-DS query ${id}`);
  const sql = reference.query.trim().replace(/;+$/, '');
  const schema = query(`DESCRIBE ${sql}`, isDuckColumn);
  const aliases = schema.map((_column, index) => `output_${index}`);
  const projections = aliases.map(
    (alias) => `CAST(${alias} AS VARCHAR) AS ${alias}`,
  );
  const values = query(
    `SELECT ${projections.join(', ')} FROM (${sql}) AS t` +
      `(${aliases.join(', ')})`,
    isRecord,
  );
  const rows = values.map((row) =>
    aliases.map((alias) => {
      const cell = row[alias];
      assert(
        cell === null || typeof cell === 'string',
        `Invalid cell ${alias}`,
      );
      return cell;
    }),
  );
  writeFileSync(join(target, `${name}.sql`), sql + '\n');
  writeFileSync(
    join(target, `${name}.json`),
    JSON.stringify({ schema, rows }) + '\n',
  );
  console.log(`${name.toUpperCase()}: ${rows.length} reference rows`);
}
writeFileSync(
  join(target, 'fixture.json'),
  JSON.stringify({ workload: 'tpcds', scale: 1, tables: fixture }, null, 2) +
    '\n',
);
