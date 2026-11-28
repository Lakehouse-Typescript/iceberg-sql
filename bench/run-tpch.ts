import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { SqlSession, decimal, formatDate, formatDecimal, icebergSource } from '../src/index.ts';
import type { IcebergField, IcebergScanTable, SqlValue } from '../src/index.ts';

interface RegisteredTable {
  name: string;
  fields: IcebergField[];
  metadataLocation: string;
  count: number;
}

interface Fixture {
  scale: number;
  tables: RegisteredTable[];
}

function compareValue(actual: SqlValue, expected: unknown, at: string): void {
  if (typeof actual === 'bigint') {
    assert(typeof expected === 'string' || typeof expected === 'number' && Number.isSafeInteger(expected), at);
    assert.equal(actual, BigInt(expected), at);
  } else if (actual && typeof actual === 'object' && actual.kind === 'date') {
    assert.equal(formatDate(actual), expected, at);
  } else if (actual && typeof actual === 'object' && actual.kind === 'decimal') {
    assert(typeof expected === 'string' || typeof expected === 'number' && Number.isSafeInteger(expected), at);
    const normalized = (value: string) => value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
    assert.equal(normalized(formatDecimal(actual)), normalized(formatDecimal(decimal(String(expected)))), at);
  } else if (typeof actual === 'number' && typeof expected === 'number' && !Number.isInteger(expected)) {
    const difference = Math.abs(actual - expected);
    assert(difference <= 1e-12 * Math.max(1, Math.abs(expected)), `${at}: ${actual} differs from ${expected}`);
  } else {
    assert.equal(actual, expected, at);
  }
}

const [directory = '.benchmark/sf1', ...requested] = process.argv.slice(2);
const target = resolve(directory);
const fixture: Fixture = JSON.parse(await readFile(join(target, 'iceberg.json'), 'utf8'));
const reference: { tables: { name: string; columns: { column_name: string; distinctValues?: number }[] }[] } =
  JSON.parse(await readFile(join(target, 'fixture.json'), 'utf8'));
const modulePath = process.env.ICEBERG_TABLE_MODULE;
const { IcebergTable } = await import(modulePath
  ? pathToFileURL(resolve(modulePath)).href
  : 'iceberg-typescript/table') as { IcebergTable: { fromMetadata(location: string): Promise<IcebergScanTable> } };
const expectedSf1: Record<string, number> = {
  region: 5, nation: 25, supplier: 10_000, part: 200_000,
  partsupp: 800_000, customer: 150_000, orders: 1_500_000, lineitem: 6_001_215,
};
assert.equal(fixture.tables.length, 8);
if (fixture.scale === 1) {
  assert.deepEqual(Object.fromEntries(fixture.tables.map(({ name, count }) => [name, count])), expectedSf1);
}
const session = new SqlSession();
for (const source of fixture.tables) {
  const table = await IcebergTable.fromMetadata(source.metadataLocation);
  const stats = reference.tables.find(({ name }) => name === source.name)?.columns;
  const fields = source.fields.map((field) => ({
    ...field, distinctValues: stats?.find(({ column_name }) => column_name === field.name)?.distinctValues ?? field.distinctValues,
  }));
  session.register(source.name, icebergSource(table, fields, { estimatedRows: source.count }));
}

const ids = requested.length ? requested.map(Number) : Array.from({ length: 22 }, (_, i) => i + 1);
if (ids.some((id) => !Number.isInteger(id) || id < 1 || id > 22)) throw new Error('TPC-H query IDs range from 1 to 22');
let passed = 0;
for (const id of ids) {
  const name = `q${String(id).padStart(2, '0')}`;
  const start = performance.now();
  try {
    const [sql, expectedText] = await Promise.all([
      readFile(join(target, `${name}.sql`), 'utf8'),
      readFile(join(target, `${name}.json`), 'utf8'),
    ]);
    const expected: Record<string, unknown>[] = JSON.parse(expectedText);
    const result = await session.query(sql);
    assert.equal(result.rows.length, expected.length, 'Row count');
    if (expected.length) assert.deepEqual(result.columns.map(({ name }) => name), Object.keys(expected[0]), 'Column names');
    for (const [rowIndex, row] of result.rows.entries()) {
      for (const [index, value] of row.entries()) {
        const { name: column } = result.columns[index];
        compareValue(value, expected[rowIndex][column], `Row ${rowIndex + 1}, ${column}`);
      }
    }
    console.log(`${name.toUpperCase()} PASS ${((performance.now() - start) / 1_000).toFixed(2)}s (${result.rows.length} rows)`);
    passed++;
  } catch (error) {
    const difference = error instanceof assert.AssertionError
      ? ` (actual ${inspect(error.actual, { breakLength: Infinity })}, expected ${inspect(error.expected, { breakLength: Infinity })})` : '';
    console.error(`${name.toUpperCase()} FAIL ${((performance.now() - start) / 1_000).toFixed(2)}s ${error instanceof Error ? error.message : error}${difference}`);
  }
}
console.log(`SF${fixture.scale}: ${passed}/${ids.length} queries passed against the reference`);
if (passed !== ids.length) process.exitCode = 1;
