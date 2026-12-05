import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { inspect, parseArgs } from 'node:util';
import {
  SqlSession,
  decimal,
  formatDate,
  formatDecimal,
  icebergSource,
} from '../../src/index.ts';
import type { SqlValue } from '../../src/index.ts';
import { compareDuckDbFloat } from '../common/duckdb-reference.ts';
import {
  isFixture,
  isRecord,
  isRegisteredFixture,
  loadIcebergTable,
  parseJson,
  parseRows,
} from '../common/fixture-data.ts';

interface Query {
  name: string;
  sql: string;
  expected: Record<string, unknown>[];
  samplesMs: number[];
  error?: string;
}

function compareValue(
  actual: SqlValue,
  expected: unknown,
  at: string,
): void {
  if (typeof actual === 'bigint') {
    assert(
      typeof expected === 'string' ||
        (typeof expected === 'number' && Number.isSafeInteger(expected)),
      at,
    );
    assert.equal(actual, BigInt(expected), at);
  } else if (
    actual &&
    typeof actual === 'object' &&
    actual.kind === 'date'
  ) {
    assert.equal(formatDate(actual), expected, at);
  } else if (
    actual &&
    typeof actual === 'object' &&
    actual.kind === 'decimal'
  ) {
    if (typeof expected === 'number' && !Number.isInteger(expected)) {
      return compareDuckDbFloat(actual, expected, at);
    }
    assert(
      typeof expected === 'string' ||
        (typeof expected === 'number' && Number.isSafeInteger(expected)),
      at,
    );
    const normalized = (value: string) =>
      value.includes('.')
        ? value.replace(/0+$/, '').replace(/\.$/, '')
        : value;
    assert.equal(
      normalized(formatDecimal(actual)),
      normalized(formatDecimal(decimal(String(expected)))),
      at,
    );
  } else if (
    typeof actual === 'number' &&
    typeof expected === 'number' &&
    !Number.isInteger(expected)
  ) {
    compareDuckDbFloat(actual, expected, at);
  } else {
    assert.equal(actual, expected, at);
  }
}

const {
  values: options,
  positionals: [directory = '.benchmark/sf1', ...requested],
} = parseArgs({
  allowPositionals: true,
  options: {
    warmup: { type: 'string', default: '0' },
    repeat: { type: 'string', default: '1' },
    report: { type: 'string' },
  },
});
const warmup = Number(options.warmup);
const repeat = Number(options.repeat);
if (
  !Number.isSafeInteger(warmup) ||
  warmup < 0 ||
  !Number.isSafeInteger(repeat) ||
  repeat < 1
) {
  throw new Error(
    'Warmup must be a nonnegative integer and repeat a positive integer',
  );
}
const ids = requested.length
  ? requested.map(Number)
  : Array.from({ length: 22 }, (_, i) => i + 1);
if (
  ids.some((id) => !Number.isInteger(id) || id < 1 || id > 22) ||
  new Set(ids).size !== ids.length
) {
  throw new Error('Select distinct TPC-H query IDs from 1 to 22');
}
const target = resolve(directory);
const fixture = parseJson(
  await readFile(join(target, 'iceberg.json'), 'utf8'),
);
const reference = parseJson(
  await readFile(join(target, 'fixture.json'), 'utf8'),
);
assert(isRegisteredFixture(fixture), 'Expected a registered TPC-H fixture');
assert(isFixture(reference), 'Expected a TPC-H reference fixture');
const icebergTable = await loadIcebergTable();
const expectedSf1: Record<string, number> = {
  region: 5,
  nation: 25,
  supplier: 10_000,
  part: 200_000,
  partsupp: 800_000,
  customer: 150_000,
  orders: 1_500_000,
  lineitem: 6_001_215,
};
assert.equal(fixture.tables.length, 8);
if (fixture.scale === 1) {
  assert.deepEqual(
    Object.fromEntries(
      fixture.tables.map(({ name, count }) => [name, count]),
    ),
    expectedSf1,
  );
}
const session = new SqlSession();
for (const source of fixture.tables) {
  const table = await icebergTable.fromMetadata(source.metadataLocation);
  const stats = reference.tables.find(
    ({ name }) => name === source.name,
  )?.columns;
  const fields = source.fields.map((field) => {
    const stat = stats?.find(
      ({ column_name: columnName }) => columnName === field.name,
    );
    const distinctValues = stat?.distinctValues ?? field.distinctValues;
    return {
      ...field,
      ...(distinctValues !== undefined && { distinctValues }),
    };
  });
  session.register(
    source.name,
    icebergSource(table, { fields, estimatedRows: source.count }),
  );
}

const queries = await Promise.all(
  ids.map(async (id): Promise<Query> => {
    const name = `q${String(id).padStart(2, '0')}`;
    const [sql, expectedText] = await Promise.all([
      readFile(join(target, `${name}.sql`), 'utf8'),
      readFile(join(target, `${name}.json`), 'utf8'),
    ]);
    const expected = parseRows(expectedText, isRecord);
    return {
      name,
      sql,
      expected,
      samplesMs: [],
    };
  }),
);
for (let round = -warmup; round < repeat; round++) {
  for (const query of queries) {
    if (query.error !== undefined) {
      continue;
    }
    const { name, sql, expected } = query;
    let label = name.toUpperCase();
    if (round < 0) {
      label += ' warmup';
    } else if (repeat > 1) {
      label += ` run ${round + 1}`;
    }
    const start = performance.now();
    try {
      const result = await session.query(sql);
      const elapsed = performance.now() - start;
      assert.equal(result.rows.length, expected.length, 'Row count');
      const [first] = expected;
      if (first) {
        assert.deepEqual(
          result.columns.map(({ name }) => name),
          Object.keys(first),
          'Column names',
        );
      }
      for (const [rowIndex, row] of result.rows.entries()) {
        const expectedRow = expected[rowIndex];
        assert(expectedRow, `Missing reference row ${rowIndex + 1}`);
        for (const [index, value] of row.entries()) {
          const column = result.columns[index]?.name;
          assert(column !== undefined, `Missing result column ${index + 1}`);
          compareValue(
            value,
            expectedRow[column],
            `Row ${rowIndex + 1}, ${column}`,
          );
        }
      }
      if (round >= 0) {
        query.samplesMs.push(elapsed);
      }
      console.log(
        `${label} PASS ${(elapsed / 1_000).toFixed(2)}s ` +
          `(${result.rows.length} rows)`,
      );
    } catch (error) {
      const difference =
        error instanceof assert.AssertionError
          ? ` (actual ${inspect(error.actual, { breakLength: Infinity })}, ` +
            `expected ${inspect(error.expected, { breakLength: Infinity })})`
          : '';
      const message = error instanceof Error ? error.message : String(error);
      query.error = message + difference;
      console.error(`${label} FAIL ${query.error}`);
    }
  }
}
const passed = queries.filter(({ error }) => error === undefined).length;
console.log(
  `SF${fixture.scale}: ${passed}/${ids.length} queries passed ` +
    'against the reference',
);
if (passed !== ids.length) {
  process.exitCode = 1;
}
const results = queries.map(({ name, samplesMs, error }) => {
  const sorted = samplesMs.toSorted((a, b) => a - b);
  let medianMs: number | null = null;
  if (error === undefined) {
    const lower = sorted[Math.floor((repeat - 1) / 2)];
    const upper = sorted[Math.floor(repeat / 2)];
    assert(
      lower !== undefined && upper !== undefined,
      'Missing timing sample',
    );
    medianMs = (lower + upper) / 2;
  }
  return {
    name,
    samplesMs,
    medianMs,
    ...(error !== undefined && { error }),
  };
});
const suiteMedianMs =
  passed === ids.length
    ? results.reduce((sum, result) => sum + (result.medianMs ?? 0), 0)
    : null;
if (suiteMedianMs !== null) {
  console.log(`Sum of query medians ${(suiteMedianMs / 1_000).toFixed(2)}s`);
}
if (options.report) {
  const snapshots = Object.fromEntries(
    fixture.tables.map(({ name, metadataLocation }) => [
      name,
      createHash('sha256').update(metadataLocation).digest('hex'),
    ]),
  );
  await writeFile(
    options.report,
    JSON.stringify(
      {
        engine: 'iceberg-sql',
        version: process.version,
        scale: fixture.scale,
        warmup,
        repeat,
        snapshots,
        suiteMedianMs,
        queries: results,
      },
      null,
      2,
    ) + '\n',
  );
}
