import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  decimal, formatDate, formatDecimal, memorySource, SqlSession,
} from '../../../src/index.ts';
import type { IcebergColumn, SqlValue } from '../../../src/index.ts';
import { isList, isRecord } from '../../helpers/fixture-values.ts';

interface ExpectedResult {
  readonly columns: readonly { name: string; type: string }[];
  readonly rows: readonly (readonly unknown[])[];
}

interface Reference {
  readonly queries: readonly {
    name: string;
    sql: string;
    expected: ExpectedResult | { error: string };
  }[];
}

function isExpectedResult(value: unknown): value is ExpectedResult {
  return (
    isRecord(value) &&
    isList(value.columns) &&
    value.columns.every(
      (column) =>
        isRecord(column) &&
        typeof column.name === 'string' &&
        typeof column.type === 'string',
    ) &&
    isList(value.rows) &&
    value.rows.every(isList)
  );
}

function isReference(value: unknown): value is Reference {
  return (
    isRecord(value) &&
    isList(value.queries) &&
    value.queries.every(
      (query) =>
        isRecord(query) &&
        typeof query.name === 'string' &&
        typeof query.sql === 'string' &&
        isRecord(query.expected) &&
        (typeof query.expected.error === 'string' ||
          isExpectedResult(query.expected)),
    )
  );
}

const fixtureUrl = new URL(
  '../../data/spark-ansi-reference.json',
  import.meta.url,
);
const fixture: unknown = JSON.parse(readFileSync(fixtureUrl, 'utf8'));
assert(isReference(fixture), 'Invalid Spark ANSI reference');

const errorMessages: Readonly<Record<string, RegExp>> = {
  AMBIGUOUS_REFERENCE: /Ambiguous (column|struct field)/,
  ARITHMETIC_OVERFLOW: /arithmetic.*range|32-bit range|64-bit range/,
  CAST_INVALID_INPUT: /Invalid (integer|floating point value|boolean)/,
  CAST_OVERFLOW: /32-bit range|64-bit range/,
  'DATATYPE_MISMATCH.CAST_WITH_FUNC_SUGGESTION': /Cannot cast integer to date/,
  'DATATYPE_MISMATCH.UNEXPECTED_INPUT_TYPE':
    /Array subscripts require an integer index/,
  DECIMAL_PRECISION_EXCEEDS_MAX_PRECISION:
    /Decimal literal exceeds precision 38/,
  DIVIDE_BY_ZERO: /Division by zero/,
  INVALID_INDEX_OF_ZERO: /SPLIT_PART index must be nonzero/,
  INVALID_ARRAY_INDEX: /Array index .* is out of bounds/,
  INVALID_NUMERIC_LITERAL_RANGE: /literal is out of range/,
  NUMERIC_VALUE_OUT_OF_RANGE: /Decimal exceeds target precision/,
};

function encode(value: SqlValue): unknown {
  if (
    typeof value === 'bigint' ||
    (typeof value === 'number' && !Number.isFinite(value))
  ) {
    return String(value);
  }
  if (value && typeof value === 'object') {
    if (value.kind === 'date') {
      return formatDate(value);
    }
    if (value.kind === 'decimal') {
      return formatDecimal(value);
    }
    if (value.kind === 'list') {
      return value.elements.map(encode);
    }
  }
  return value;
}

function sparkColumn({
  name,
  type,
  icebergType,
  icebergFieldType,
}: IcebergColumn) {
  if (type === 'integer') {
    return { name, type: 'int' };
  }
  if (type === 'decimal') {
    return { name, type: icebergType };
  }
  if (type === 'double' && icebergType === 'float') {
    return { name, type: 'float' };
  }
  if (
    icebergFieldType?.type === 'list' &&
    icebergFieldType.element === 'string'
  ) {
    return { name, type: 'array<string>' };
  }
  return { name, type };
}

function normalizeRows(
  rows: readonly (readonly unknown[])[],
  columns: ExpectedResult['columns'],
): unknown[][] {
  return rows.map((row) =>
    row.map((value, index) => {
      if (
        columns[index]?.type.startsWith('decimal(') &&
        typeof value === 'string' &&
        /^-?\d+\.\d+$/.test(value)
      ) {
        return value.replace(/0+$/, '').replace(/\.$/, '');
      }
      return value;
    }),
  );
}

for (const { name, sql, expected } of fixture.queries) {
  test(`Spark ANSI ${name}`, async () => {
    const query = new SqlSession().query(sql);
    if ('error' in expected) {
      const pattern = errorMessages[expected.error];
      if (!pattern) {
        await query.catch(() => {});
        assert.fail(`Unknown Spark error category ${expected.error}`);
      }
      await assert.rejects(query, pattern);
      return;
    }
    const { columns, rows } = await query;
    assert.deepEqual(columns.map(sparkColumn), expected.columns);
    assert.deepEqual(
      normalizeRows(
        rows.map((row) => row.map(encode)),
        expected.columns,
      ),
      normalizeRows(expected.rows, expected.columns),
    );
  });
}

test('array bounds use the full BIGINT index', async () => {
  await assert.rejects(
    new SqlSession().query("SELECT SPLIT('a,b', ',')[$1]", {
      parameters: [4294967296n],
    }),
    { sqlCode: 'INVALID_ARRAY_INDEX', message: /4294967296 is out of bounds/ },
  );
});

test('Spark numeric suffixes preserve signed values and types', async () => {
  const sql = new SqlSession();
  const { columns, rows } = await sql.query(
    'SELECT +1l AS small, -9223372036854775808L AS low, ' +
    '9223372036854775807L AS high, 1.2345678F AS fraction, -0e1f AS zero',
  );
  assert.deepEqual(
    columns.map(sparkColumn).map(({ type }) => type),
    ['bigint', 'bigint', 'bigint', 'float', 'float'],
  );
  assert.deepEqual(rows, [[
    1n, -9223372036854775808n, 9223372036854775807n,
    Math.fround(1.2345678), -0,
  ]]);
  for (const literal of ['9223372036854775808L', '-9223372036854775809L',
    '1e39F']) {
    await assert.rejects(
      sql.query('SELECT ' + literal), { sqlCode: 'NUMERIC_OUT_OF_RANGE' },
    );
  }
  await assert.rejects(sql.query('SELECT 1.2L'), { sqlCode: 'SYNTAX_ERROR' });
  const ordered = await sql.query('SELECT 1 ORDER BY 99L');
  assert.deepEqual(ordered.rows, [[1]]);

});


test('Spark orders nested nulls first and compares structs in field order',
  async () => {
    const shape: IcebergColumn['icebergFieldType'] = {
      type: 'struct',
      fields: [{ name: 'z', type: 'int' }, { name: 'a', type: 'int' }],
    };
    const sql = new SqlSession().register('pairs', memorySource([
      { name: 'list_a', type: 'list' }, { name: 'list_b', type: 'list' },
      { name: 'struct_a', type: 'struct', icebergFieldType: shape },
      { name: 'struct_b', type: 'struct', icebergFieldType: shape },
    ], [
      [
        { kind: 'list', elements: [null, 1] },
        { kind: 'list', elements: [0, 1] },
        { kind: 'struct', fields: { z: 1, a: 9 } },
        { kind: 'struct', fields: { a: 0, z: 2 } },
      ],
      [
        { kind: 'list', elements: [1, 0] },
        { kind: 'list', elements: [1, null] },
        { kind: 'struct', fields: { z: null, a: 10 } },
        { kind: 'struct', fields: { z: 0, a: 0 } },
      ],
    ]));
    const result = await sql.query(
      'SELECT list_a < list_b, struct_a < struct_b FROM pairs ORDER BY list_a',
    );
    assert.deepEqual(result.rows, [[true, true], [false, true]]);
    const sorted = await sql.query(
      'SELECT struct_a.a FROM pairs ORDER BY struct_a',
    );
    assert.deepEqual(sorted.rows, [[10], [9]]);
  },
);

test('REGEXP_SUBSTR returns NULL for empty and absent matches', async () => {
  const { rows } = await new SqlSession().query(
    "SELECT REGEXP_SUBSTR('a', '^'), REGEXP_SUBSTR('', '^'), " +
      "REGEXP_SUBSTR('a', 'b'), REGEXP_SUBSTR('ab', 'b')",
  );
  assert.deepEqual(rows, [[null, null, null, 'b']]);
});

test('FLOAT arithmetic rounds before the next expression and preserves type',
  async () => {
    const sql = new SqlSession().register('samples', memorySource([
      { name: 'value', type: 'double', icebergType: 'float' },
    ], [[16777216], [null]]));
    const { columns, rows } = await sql.query(
      'SELECT value + 1F AS single, (value + 1F) - value AS rounded, ' +
      'value + 1 AS mixed, value / 2F AS divided FROM samples',
    );
    assert.deepEqual(columns.map(sparkColumn).map(({ type }) => type), [
      'float', 'float', 'double', 'double',
    ]);
    assert.deepEqual(rows, [[16777216, 0, 16777217, 8388608], [
      null, null, null, null,
    ]]);
    const aggregate = await sql.query(
      'SELECT SUM(value + 1F) AS total FROM samples',
    );
    assert.deepEqual(aggregate.rows, [[16777216]]);
  },
);

test('ABS and ROUND enforce the signed limits of their integral types',
  async () => {
    const sql = new SqlSession().register('samples', memorySource([
      { name: 'low', type: 'integer' },
      { name: 'high', type: 'integer' },
    ], [[-2147483648, 2147483647]]));
    for (const statement of [
      'SELECT ABS(-2147483648)',
      'SELECT ABS(low) FROM samples',
      'SELECT ABS(-9223372036854775808L)',
      'SELECT ROUND(2147483647, -1)',
      'SELECT ROUND(high, -1) FROM samples',
      'SELECT ROUND(9223372036854775807L, -1)',
    ]) {
      await assert.rejects(sql.query(statement), {
        sqlCode: 'NUMERIC_OUT_OF_RANGE',
      });
    }
    const { rows } = await sql.query(
      'SELECT ABS(-2147483647), ROUND(2147483644, -1), ' +
        'ROUND(2147483647, 2), ROUND(1 / 0, CAST(NULL AS INT))',
    );
    assert.deepEqual(rows, [[2147483647, 2147483640, 2147483647, null]]);
  },
);

test('Numeric scalar results retain FLOAT and declared DECIMAL types',
  async () => {
    const sql = new SqlSession().register('samples', memorySource([
      { name: 'value', type: 'double', icebergType: 'float' },
    ], [[Math.fround(1.234)], [null]]));
    const { columns, rows } = await sql.query(
      'SELECT ROUND(value, 2), ROUND(value, 2) = 1.23F, ABS(-value), ' +
        'LEAST(value, 2F), GREATEST(value, 0F), GREATEST(value, 0D), ' +
        'ABS(CAST(-1.25 AS DECIMAL(8,2))) FROM samples',
    );
    assert.deepEqual(columns.map(({ icebergType }) => icebergType), [
      'float', undefined, 'float', 'float', 'float', undefined, 'decimal(8,2)',
    ]);
    const exact = { kind: 'decimal', coefficient: 125n, scale: 2 };
    assert.deepEqual(rows, [
      [
        Math.fround(1.23), true, Math.fround(1.234), Math.fround(1.234),
        Math.fround(1.234), Math.fround(1.234), exact,
      ],
      [null, null, null, 2, 0, 0, exact],
    ]);
  },
);

test('FLOOR and CEIL use Spark decimal coercion and result types',
  async () => {
    const sql = new SqlSession();
    const { columns, rows } = await sql.query(
      'SELECT FLOOR(1.2F, 8), FLOOR(1.9999999999999998D, 0), ' +
        'CEIL(1.00000008F, 7), CEIL(CAST(1 AS DECIMAL(8,0)))',
    );
    assert.deepEqual(columns.map(({ icebergType }) => icebergType), [
      'decimal(15,7)', 'decimal(16,0)', 'decimal(15,7)', 'decimal(8,0)',
    ]);
    assert.deepEqual(rows, [[
      { kind: 'decimal', coefficient: 12000000n, scale: 7 },
      { kind: 'decimal', coefficient: 2n, scale: 0 },
      { kind: 'decimal', coefficient: 10000001n, scale: 7 },
      { kind: 'decimal', coefficient: 1n, scale: 0 },
    ]]);
    await assert.rejects(sql.query('SELECT CEIL(1, CAST(NULL AS INT))'), {
      sqlCode: 'INVALID_ARGUMENT',
    });
  },
);

test('NULLIF skips its second argument when the first is NULL', async () => {
  const sql = new SqlSession().register('samples', memorySource([
    { name: 'value', type: 'integer' },
  ], [[null], [2]]));
  assert.deepEqual((await sql.query(
    'SELECT NULLIF(value, 2 / COALESCE(value, 0)) FROM samples',
  )).rows, [[null], [2]]);
  await assert.rejects(sql.query('SELECT NULLIF(2, 1 / 0)'), {
    sqlCode: 'DIVISION_BY_ZERO',
  });
});

test('NULLIF preserves decimal precision and scale in division', async () => {
  const sql = new SqlSession().register('ratios', memorySource([
    { name: 'numerator', type: 'decimal', icebergType: 'decimal(10,0)' },
    { name: 'denominator', type: 'decimal', icebergType: 'decimal(18,0)' },
  ], [[decimal('1'), decimal('3')], [decimal('1'), decimal('3000000')]]));
  const plain = await sql.query('SELECT numerator / denominator FROM ratios');
  const guarded = await sql.query(
    'SELECT numerator / NULLIF(denominator, CAST(0 AS DECIMAL(18, 0))) ' +
      'FROM ratios',
  );
  assert.equal(guarded.columns[0]?.icebergType, plain.columns[0]?.icebergType);
  assert.deepEqual(guarded.rows, plain.rows);
});

test('SUM of untyped NULL returns a double in groups and windows', async () => {
  const { columns, rows } = await new SqlSession().query(
    'SELECT SUM(NULL) AS grouped, SUM(NULL) OVER () AS windowed',
  );
  assert.deepEqual(columns.map(sparkColumn).map(({ type }) => type), [
    'double', 'double',
  ]);
  assert.deepEqual(rows, [[null, null]]);
});
