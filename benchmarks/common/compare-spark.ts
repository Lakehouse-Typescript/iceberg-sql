import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  formatDate,
  formatDecimal,
  formatTimestamp,
  icebergSource,
  SqlSession,
} from '../../src/index.ts';
import type { IcebergColumn, SqlValue } from '../../src/index.ts';
import { parseSql } from '../../src/parser/parse.ts';
import {
  isList,
  isRecord,
  isRegisteredTable,
  loadIcebergTable,
} from './fixture-data.ts';

function sparkType({ type, icebergType }: IcebergColumn): string {
  if (type === 'integer') {
    return 'int';
  }
  if (type === 'decimal') {
    return icebergType ?? type;
  }
  if (type === 'double' && icebergType === 'float') {
    return 'float';
  }
  if (type === 'timestamp') {
    return 'timestamp_ntz';
  }
  if (type === 'timestamptz') {
    return 'timestamp';
  }
  if (type === 'unknown') {
    return 'void';
  }
  return type;
}

function encode(value: SqlValue): unknown {
  if (
    typeof value === 'bigint' ||
    (typeof value === 'number' && !Number.isFinite(value))
  ) {
    return String(value);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  switch (value.kind) {
    case 'date':
      return formatDate(value);
    case 'decimal':
      return formatDecimal(value);
    case 'timestamp':
      return formatTimestamp(value);
    case 'list':
      return value.elements.map(encode);
    case 'struct':
      return Object.values(value.fields).map(encode);
    case 'map':
      return value.entries.map(([k, v]) => [encode(k), encode(v)]);
    default:
      return value;
  }
}

function cellMatches(
  actual: unknown,
  expected: unknown,
  type: string,
): boolean {
  if (type === 'double' || type === 'float') {
    if (typeof actual === 'number' && typeof expected === 'number') {
      return (
        Math.abs(actual - expected) <= 1e-12 * Math.max(1, Math.abs(expected))
      );
    }
  }
  if (isList(actual) && isList(expected)) {
    return (
      actual.length === expected.length &&
      actual.every((value, i) => cellMatches(value, expected[i], type))
    );
  }
  return actual === expected;
}

function checkRows(
  actual: readonly (readonly unknown[])[],
  expected: readonly (readonly unknown[])[],
  types: readonly string[],
  ordered: boolean,
): void {
  assert.equal(actual.length, expected.length, 'Row count');
  const same = (a: readonly unknown[], b: readonly unknown[]) =>
    a.length === b.length &&
    a.every((value, i) => cellMatches(value, b[i], types[i] ?? ''));
  const remaining = ordered ? [] : [...actual];
  for (const [i, reference] of expected.entries()) {
    if (ordered) {
      const row = actual[i];
      assert(
        row && same(row, reference),
        `Row ${i + 1}: ${JSON.stringify(row)} differs from ` +
          JSON.stringify(reference),
      );
    } else {
      const match = remaining.findIndex((row) => same(row, reference));
      assert(match >= 0, `Missing row ${JSON.stringify(reference)}`);
      remaining[match] = remaining.at(-1) ?? [];
      remaining.pop();
    }
  }
}

function orderedQuery(sql: string): boolean {
  const statement = parseSql(sql);
  let query = statement;
  while (query.type === 'with') {
    query = query.in;
  }
  return (
    query.type === 'ordered' ||
    (query.type === 'select' && !!query.orderBy?.length)
  );
}

const {
  positionals: [path, ...requested],
} = parseArgs({ allowPositionals: true });
assert(
  path,
  'Usage: node benchmarks/common/compare-spark.ts ' +
    '<reference.json> [query names]',
);
const reference: unknown = JSON.parse(await readFile(path, 'utf8'));
assert(
  isRecord(reference) &&
    isList(reference.tables) &&
    isList(reference.queries),
);
const iceberg = await loadIcebergTable();
const session = new SqlSession();
for (const table of reference.tables) {
  assert(isRegisteredTable(table), 'Invalid reference table');
  const provider = await iceberg.fromMetadata(table.metadataLocation);
  session.register(
    table.name,
    icebergSource(provider, {
      fields: table.fields,
      estimatedRows: table.count,
    }),
  );
}

let matched = 0;
let total = 0;
for (const query of reference.queries) {
  assert(
    isRecord(query) &&
      typeof query.name === 'string' &&
      typeof query.sql === 'string',
  );
  if (requested.length && !requested.includes(query.name)) {
    continue;
  }
  total++;
  try {
    const expected = query.expected;
    assert(isRecord(expected), 'Missing Spark result');
    assert(!expected.error, `Spark returned ${String(expected.error)}`);
    assert(
      isList(expected.columns) &&
        isList(expected.rows) &&
        expected.rows.every(isList),
    );
    const types = expected.columns.map((column) => {
      assert(isRecord(column) && typeof column.type === 'string');
      return column.type;
    });
    const result = await session.query(query.sql);
    const actualTypes = result.columns.map(sparkType);
    const schema =
      actualTypes.join() === types.join()
        ? ''
        : `Types ${actualTypes.join(', ')} differ from Spark ` +
          types.join(', ');
    let values = '';
    try {
      checkRows(
        result.rows.map((row) => row.map(encode)),
        expected.rows,
        types,
        typeof query.ordered === 'boolean'
          ? query.ordered
          : orderedQuery(query.sql),
      );
    } catch (error) {
      values = error instanceof Error ? error.message : String(error);
    }
    assert(!schema && !values, [schema, values].filter(Boolean).join('. '));
    console.log(`${query.name} PASS (${result.rows.length} rows)`);
    matched++;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`${query.name} FAIL ${message}`);
  }
}
assert(total, 'No matching queries in the reference');
console.log(`${matched}/${total} queries match Spark values and types`);
process.exitCode = matched === total ? 0 : 1;
