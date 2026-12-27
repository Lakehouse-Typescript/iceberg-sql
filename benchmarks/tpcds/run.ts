import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  SqlSession,
  decimal,
  formatDate,
  formatDecimal,
  icebergSource,
} from '../../src/index.ts';
import type { SqlValue } from '../../src/index.ts';
import { compareDuckDbFloat } from '../common/duckdb-reference.ts';
import { normalizeDecimalText } from '../common/format.ts';
import {
  checkTpcdsScale,
  tpcdsQueryIds,
  tpcdsReferenceRows,
} from './workloads.ts';
import {
  isList,
  isRecord,
  isRegisteredFixture,
  isString,
  loadIcebergTable,
  parseJson,
} from '../common/fixture-data.ts';

interface Reference {
  readonly schema: { column_name: string; column_type: string }[];
  readonly rows: (string | null)[][];
}

function isReference(value: unknown): value is Reference {
  return (
    isRecord(value) &&
    isList(value.schema) &&
    value.schema.every(
      (column) =>
        isRecord(column) &&
        isString(column.column_name) &&
        isString(column.column_type),
    ) &&
    isList(value.rows) &&
    value.rows.every(
      (row) =>
        isList(row) && row.every((cell) => cell === null || isString(cell)),
    )
  );
}

function normalizedDecimal(value: string): string {
  return normalizeDecimalText(formatDecimal(decimal(value)));
}

function compareValue(
  actual: SqlValue,
  expected: string | null,
  type: string,
  at: string,
): void {
  if (actual === null || expected === null) {
    return assert.equal(actual, expected, at);
  }
  if (typeof actual === 'string') {
    return assert.equal(actual, expected, at);
  }
  if (typeof actual === 'boolean') {
    return assert.equal(String(actual), expected, at);
  }
  if (typeof actual === 'object' && actual.kind === 'date') {
    return assert.equal(formatDate(actual), expected, at);
  }
  const approximate = type === 'DOUBLE' || type === 'FLOAT';
  const integral = /^(?:TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT)$/.test(
    type,
  );
  if (typeof actual === 'bigint' && !approximate) {
    return assert.equal(String(actual), normalizedDecimal(expected), at);
  }
  if (
    typeof actual === 'object' &&
    actual.kind === 'decimal' &&
    !approximate
  ) {
    return assert.equal(
      normalizedDecimal(formatDecimal(actual)),
      normalizedDecimal(expected),
      at,
    );
  }
  if (typeof actual === 'number' && integral) {
    assert(Number.isSafeInteger(actual), at);
    return assert.equal(BigInt(actual), BigInt(expected), at);
  }
  assert(approximate || type.startsWith('DECIMAL('), at);
  assert(
    typeof actual === 'number' ||
      typeof actual === 'bigint' ||
      (typeof actual === 'object' && actual.kind === 'decimal'),
    at,
  );
  compareDuckDbFloat(actual, Number(expected), at);
}

const [directory = '.benchmark/tpcds-sf1', ...requested] =
  process.argv.slice(2);
const target = resolve(directory);
const ids = tpcdsQueryIds(requested);
const fixture = parseJson(
  await readFile(join(target, 'iceberg.json'), 'utf8'),
);
assert(isRegisteredFixture(fixture), 'Expected a registered TPC-DS fixture');
assert.equal(fixture.workload, 'tpcds');
checkTpcdsScale(fixture.scale, fixture.tables);
const icebergTable = await loadIcebergTable();
const session = new SqlSession();
for (const source of fixture.tables) {
  const table = await icebergTable.fromMetadata(source.metadataLocation);
  session.register(
    source.name,
    icebergSource(table, {
      fields: source.fields,
      estimatedRows: source.count,
    }),
  );
}

let passed = 0;
for (const id of ids) {
  const name = `q${String(id).padStart(2, '0')}`;
  const start = performance.now();
  try {
    const [sql, golden] = await Promise.all([
      readFile(join(target, `${name}.sql`), 'utf8'),
      readFile(join(target, `${name}.json`), 'utf8'),
    ]);
    const expected = parseJson(golden);
    assert(isReference(expected), `Invalid reference result for ${name}`);
    const referenceRows = tpcdsReferenceRows(
      name,
      expected.schema.map(({ column_name: columnName }) => columnName),
      expected.rows,
    );
    const result = await session.query(sparkIdentifiers(sql));
    assert.equal(
      result.columns.length,
      expected.schema.length,
      'Column count',
    );
    assert.equal(result.rows.length, referenceRows.length, 'Row count');
    for (const [rowIndex, row] of result.rows.entries()) {
      const expectedRow = referenceRows[rowIndex];
      assert(expectedRow, `Missing reference row ${rowIndex + 1}`);
      for (const [columnIndex, value] of row.entries()) {
        const column: Reference['schema'][number] | undefined =
          expected.schema[columnIndex];
        const cell: string | null | undefined = expectedRow[columnIndex];
        assert(column && cell !== undefined, 'Missing reference column');
        compareValue(
          value,
          cell,
          column.column_type,
          `Row ${rowIndex + 1}, ${column.column_name}`,
        );
      }
    }
    console.log(
      `${name.toUpperCase()}` +
        ' PASS ' +
        `${((performance.now() - start) / 1000).toFixed(2)}` +
        's (' +
        `${result.rows.length}` +
        ' rows)',
    );
    passed++;
  } catch (error) {
    console.error(
      `${name.toUpperCase()}` +
        ' FAIL ' +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
console.log(
  `TPC-DS SF1: ${passed}/${ids.length} queries matched the reference`,
);
if (passed !== ids.length) {
  process.exitCode = 1;
}
import { sparkIdentifiers } from '../common/spark-manifest.ts';
