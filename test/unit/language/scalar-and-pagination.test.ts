import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decimal,
  memorySource,
  SqlLimitError,
  SqlSession,
  timestamp,
} from '../../../src/index.ts';
import type {
  IcebergColumn,
  ScanRequest,
  SqlRow,
  TableProviderWithCapabilities,
} from '../../../src/index.ts';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import type { Expr } from '../../../src/parser/ast.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import { run as runTopNPartition } from
  '../../../src/query/select/top-n-partition.ts';
import { requireValue } from '../../../src/shared/require-value.ts';
import { loadPartitionProgram } from '../../helpers/fixture-values.ts';

test('evaluates Spark-style string functions, including Unicode and null concatenation', async () => {
  const sql = new SqlSession();
  const result = await sql.query(
    "SELECT lower('ClOÉ'), upper('ClOé'), length('a😀é'),\n" +
      "    trim('  spaced  '), trim(leading '😀' FROM " +
      "'😀😀abc😀'), trim(trailing FROM '  spaced  '),\n" +
      "    concat('order-', 7, '-east'), concat('a', NULL), 'a' " +
      "|| NULL, 'x' || (2 + 3) || 'z',\n" +
      "    char_length('abc  ')",
  );
  assert.deepEqual(result.rows, [
    [
      'cloé',
      'CLOÉ',
      3,
      'spaced',
      'abc😀',
      '  spaced',
      'order-7-east',
      null,
      null,
      'x5z',
      5,
    ],
  ]);
  assert.deepEqual(
    result.columns.map(({ type }) => type),
    [
      'string',
      'string',
      'integer',
      'string',
      'string',
      'string',
      'string',
      'string',
      'string',
      'string',
      'integer',
    ],
  );
  assert.deepEqual(
    (await sql.query(`SELECT length(NULL), trim(NULL), trim('text', NULL)`))
      .rows,
    [[null, null, null]],
  );
  assert.deepEqual(
    parseSql("SELECT '9' || 8 + 3"),
    parseSql("SELECT ('9' || 8) + 3"),
  );
});

test('formats float and double values like Spark in strings and concatenation', async () => {
  const { rows } = await new SqlSession().query(
    "SELECT 'v' || 1.0D, CONCAT('v', 1.0D), " +
      "CAST(CAST(0.1 AS FLOAT) AS STRING), " +
      "CAST(CAST(0.0001 AS FLOAT) AS STRING), " +
      "CAST(CAST(1E7 AS FLOAT) AS STRING), 'v' || CAST(0.1 AS FLOAT)",
  );
  assert.deepEqual(rows, [['v1.0', 'v1.0', '0.1', '1.0E-4', '1.0E7', 'v0.1']]);
});

test('limits repeat and padding output before allocating oversized strings', async () => {
  const sql = new SqlSession({ limits: { maxStringLength: 8 } });
  const result = await sql.query(
    "SELECT repeat('xy', 4), lpad('x', 6, 'ab'), rpad('ab', 5, '😀')",
  );
  assert.deepEqual(result.rows, [['xyxyxyxy', 'ababax', 'ab😀😀😀']]);

  const oversized: readonly (readonly [string, string, number])[] = [
    ["SELECT repeat('x', 9)", 'repeat', 9],
    ["SELECT lpad('x', 9)", 'lpad', 9],
    ["SELECT rpad('x', 9)", 'rpad', 9],
    ["SELECT lpad('x', 6, '😀')", 'lpad', 11],
  ];
  for (const [query, operator, actual] of oversized) {
    await assert.rejects(sql.query(query), (error: unknown) => {
      assert(error instanceof SqlLimitError);
      assert.equal(error.limitName, 'maxStringLength');
      assert.equal(error.limit, 8);
      assert.equal(error.actual, actual);
      assert.equal(error.operator, operator);
      return true;
    });
  }
  await assert.rejects(
    new SqlSession().query("SELECT repeat('x', 1000001)"),
    { sqlCode: 'LIMIT_EXCEEDED' },
  );
});

test('maxStringLength applies in VALUES, UNNEST, and join predicates', async () => {
  const sql = new SqlSession({ limits: { maxStringLength: 3 } });
  const oversized = [
    "VALUES (REPEAT('x', 4))",
    "SELECT value FROM VALUES (REPEAT('x', 4)) AS t(value)",
    "SELECT element FROM UNNEST(SPLIT(REPEAT('x,', 2), ',')) AS u(element)",
    "SELECT a.value FROM (VALUES (1)) a(value) JOIN (VALUES (1)) b(value) " +
      "ON REPEAT('x', 4) = 'xxxx'",
  ];
  for (const query of oversized) {
    await assert.rejects(sql.query(query), {
      sqlCode: 'LIMIT_EXCEEDED',
    });
  }
  assert.deepEqual((await sql.query("VALUES (REPEAT('x', 3))")).rows, [
    ['xxx'],
  ]);

  const larger = new SqlSession({
    limits: { maxStringLength: 1_000_001 },
  });
  const value = (await larger.query("VALUES (REPEAT('x', 1000001))"))
    .rows[0]?.[0];
  assert.equal(typeof value, 'string');
  assert.equal(typeof value === 'string' ? value.length : undefined, 1_000_001);
});

test('maxStringLength applies in aggregate and pruned subquery predicates', async () => {
  const table = memorySource(
    [
      { name: 's', type: 'string' },
      { name: 'n', type: 'integer' },
      { name: 'id', type: 'integer' },
    ],
    [['ab', 4, 1]],
  );
  const full = new SqlSession({ limits: { maxStringLength: 3 } })
    .register('t', table);
  const restricted = new SqlSession({
    access: 'restricted',
    limits: { maxStringLength: 3 },
  }).register('t', table);
  const assertStringLimit = async (query: Promise<unknown>) => {
    await assert.rejects(query, (error: unknown) => {
      assert(error instanceof SqlLimitError);
      assert.equal(error.limitName, 'maxStringLength');
      return true;
    });
  };

  await assertStringLimit(full.query(
    'SELECT COUNT(*) FROM t WHERE LENGTH(REPEAT(s, n)) > 0',
  ));
  for (const query of [
    'SELECT id FROM (SELECT * FROM t WHERE LENGTH(REPEAT(s, n)) > 0) q',
    'WITH q AS (SELECT * FROM t WHERE LENGTH(REPEAT(s, n)) > 0) ' +
      'SELECT id FROM q',
  ]) {
    await assertStringLimit(restricted.query(query));
  }
});

test('casts lists, structs and maps to readable SQL strings', async () => {
  const rows: readonly SqlRow[] = [[
    { kind: 'list', elements: [1, null, 'x'] },
    { kind: 'struct', fields: { name: 'User01', score: 2 } },
    { kind: 'map', entries: [['a', 1], ['b', null]] },
  ]];
  const sql = new SqlSession().register(
    'complex_values',
    memorySource(
      [
        { name: 'items', type: 'list' },
        { name: 'record', type: 'struct' },
        { name: 'attributes', type: 'map' },
      ],
      rows,
    ),
  );

  assert.deepEqual(
    (
      await sql.query(
        'SELECT CAST(items AS STRING), CAST(record AS STRING), ' +
          'CAST(attributes AS STRING) FROM complex_values',
      )
    ).rows,
    [['[1, null, x]', '{User01, 2}', '{a -> 1, b -> null}']],
  );
});

test('casts doubles and timestamps to Spark-compatible strings', async () => {
  const result = await new SqlSession().query(
    "SELECT CAST(1.0D AS STRING), CAST(-0.0D AS STRING), " +
      "CAST(0.0001D AS STRING), CAST(10000000.0D AS STRING), " +
      "CAST(TIMESTAMP '2024-02-29T12:34:56' AS STRING)",
  );
  assert.deepEqual(result.rows, [[
    '1.0', '-0.0', '1.0E-4', '1.0E7', '2024-02-29 12:34:56',
  ]]);
});

test('casts zoned timestamp text back to an unzoned instant', async () => {
  const sql = new SqlSession();
  const direct = await sql.query(
    "SELECT CAST(TIMESTAMPTZ '2024-02-29T12:34:56+02:00' AS TIMESTAMP)",
  );
  const roundTrip = await sql.query(
    "SELECT CAST(CAST(TIMESTAMPTZ '2024-02-29T12:34:56+02:00' AS STRING) " +
      'AS TIMESTAMP)',
  );
  assert.deepEqual(direct.rows, [[timestamp('2024-02-29T10:34:56')]]);
  assert.deepEqual(roundTrip.rows, direct.rows);
});

test('preserves common decimal precision and scale for LEAST and GREATEST', async () => {
  const sql = new SqlSession();
  const result = await sql.query(
    'SELECT LEAST(1, 2.5), GREATEST(3, 2.5), LEAST(NULL, 2.5)',
  );
  assert.deepEqual(result.rows, [[
    decimal('1.0'), decimal('3.0'), decimal('2.5'),
  ]]);
  assert.deepEqual(
    result.columns.map(({ icebergType }) => icebergType),
    ['decimal(11,1)', 'decimal(11,1)', 'decimal(2,1)'],
  );
});

test('rounds exact decimal and integer values and integrates scalar functions with aggregation', async () => {
  const sql = new SqlSession();
  const result = await sql.query(
    'SELECT round(9.995, 2), round(-9.995, 2), round(149, -2), ' +
      'round(-150, -2),\n' +
      '    round(9007199254740993, -1), abs(-9007199254740993), ' +
      'abs(-1.230), nullif(7, 7.00), nullif(7, NULL),\n' +
      '    greatest(NULL, 9007199254740993, 5), least(NULL, 2, ' +
      '1.25), least(NULL, NULL)',
  );
  assert.deepEqual(result.rows, [
    [
      decimal('10.00'),
      decimal('-10.00'),
      100,
      -200,
      9007199254740990n,
      9007199254740993n,
      decimal('1.230'),
      null,
      7,
      9007199254740993n,
      decimal('1.25'),
      null,
    ],
  ]);
  assert.deepEqual(
    result.columns.map(({ type }) => type),
    [
      'decimal',
      'decimal',
      'integer',
      'integer',
      'bigint',
      'bigint',
      'decimal',
      'integer',
      'integer',
      'bigint',
      'decimal',
      'unknown',
    ],
  );
  const grouped = await sql.query(
    'SELECT lower(trim(region)) AS region, round(sum(amount), ' +
      '$1) FROM\n' +
      "    (VALUES (' WEST ', 1.255), ('west', 2.000), ('East', " +
      '4.125)) AS events(region, amount)\n' +
      '    GROUP BY lower(trim(region)) ORDER BY region',
    { parameters: [2] },
  );
  assert.deepEqual(grouped.rows, [
    ['east', decimal('4.13')],
    ['west', decimal('3.26')],
  ]);
  await assert.rejects(
    sql.query('SELECT round(2.34, x) FROM (VALUES (1)) t(x)'),
    /ROUND scale must be constant/,
  );
  await assert.rejects(
    sql.query("SELECT round('text')"),
    /ROUND expects numeric/,
  );
  await assert.rejects(
    sql.query('SELECT lower()'),
    /LOWER expects 1 arguments/,
  );
});

test('casts temporal, numeric, boolean, and interval values across types', async () => {
  const sql = new SqlSession();
  const { rows } = await sql.query(`
    SELECT CAST(' 2024-02-29 ' AS TIMESTAMP_LTZ),
           CAST('2024-02-29' AS TIMESTAMP_NTZ),
           TRY_CAST('2023-02-29' AS TIMESTAMP_NTZ)
  `);
  assert.deepEqual(rows, [[
    timestamp('2024-02-29T00:00:00Z'),
    timestamp('2024-02-29T00:00:00'),
    null,
  ]]);
  await assert.rejects(
    sql.query("SELECT CAST('2023-02-29' AS TIMESTAMP_LTZ)"),
    /Invalid timestamp/,
  );

  const boundaries = await sql.query(
    "SELECT CAST(TRUE AS INT), CAST(TRUE AS BIGINT), " +
      "CAST(FALSE AS BOOLEAN), CAST('false' AS BOOLEAN), " +
      "CAST(1.25 AS DOUBLE), CAST('1.25' AS DOUBLE), " +
      "CAST(1.23456789 AS FLOAT), CAST(123 AS DECIMAL(5,2)), " +
      "CAST(FALSE AS DECIMAL(2,1)), CAST(1.5 AS TIMESTAMPTZ), " +
      "CAST(TIMESTAMP '1969-12-31T23:59:59.5Z' AS BIGINT), " +
      "CAST(TIMESTAMP '1969-12-31T23:59:59.5Z' AS INTEGER), " +
      "CAST(DATE '2024-02-29' AS TIMESTAMP), " +
      "CAST(DATE '2024-02-29' AS DATE), " +
      "CAST(TIMESTAMP '2024-02-29T12:00:00Z' AS DATE), " +
      "CAST(TIMESTAMP '2024-02-29T12:00:00' AS TIMESTAMP), " +
      "CAST('2024-02-29' AS DATE), CAST(0 AS BOOLEAN), " +
      "CAST(CAST(0 AS BIGINT) AS BOOLEAN), " +
      "CAST(CAST(0 AS DECIMAL(2,1)) AS BOOLEAN), " +
      "CAST(TRUE AS DOUBLE), " +
      "CAST(TIMESTAMP '1970-01-01T00:00:01Z' AS DOUBLE), " +
      "CAST(INTERVAL '1.5' SECOND AS DECIMAL(10,2)), " +
      "CAST(INTERVAL '2' DAY AS DECIMAL(10,1)), " +
      "CAST(TIMESTAMP '1970-01-01T00:00:01Z' AS DECIMAL(20,9)), " +
      "CAST(INTERVAL '2' DAY AS BIGINT), CAST(2 AS INTERVAL DAY), " +
      "CAST(CAST(2 AS BIGINT) AS INTERVAL DAY), " +
      "CAST('2' AS INTERVAL DAY), " +
      "CAST(INTERVAL '2' DAY AS INTERVAL DAY TO SECOND), " +
      "CAST(INTERVAL '2' DAY AS INTEGER), " +
      "CAST('2024-02-29T12:34:56.789' AS TIMESTAMP(2)), " +
      "TRY_CAST('no' AS INTEGER), TRY_CAST('999999999999' AS INTEGER)",
  );
  assert.deepEqual(boundaries.rows, [[
    1,
    1n,
    false,
    false,
    1.25,
    1.25,
    Math.fround(1.23456789),
    decimal('123.00'),
    decimal('0.0'),
    timestamp(1_500_000_000n, true),
    -1n,
    -1,
    timestamp('2024-02-29T00:00:00'),
    { kind: 'date', day: 19782 },
    { kind: 'date', day: 19782 },
    timestamp('2024-02-29T12:00:00'),
    { kind: 'date', day: 19782 },
    false,
    false,
    false,
    1,
    1,
    decimal('1.50'),
    decimal('2.0'),
    decimal('1.000000000'),
    2n,
    { kind: 'interval', type: 'interval day', value: 172_800_000_000n },
    { kind: 'interval', type: 'interval day', value: 172_800_000_000n },
    { kind: 'interval', type: 'interval day', value: 172_800_000_000n },
    {
      kind: 'interval',
      type: 'interval day to second',
      value: 172_800_000_000n,
    },
    2,
    timestamp('2024-02-29T12:34:56.79'),
    null,
    null,
  ]]);
  const dynamicTryCasts = await sql.query(
    'SELECT TRY_CAST($1 AS INTEGER), TRY_CAST($2 AS INTEGER), ' +
      'TRY_CAST($3 AS TIMESTAMPTZ)',
    { parameters: [1, 'bad', Infinity] },
  );
  assert.deepEqual(dynamicTryCasts.rows, [[
    1, null, null,
  ]]);

  await assert.rejects(
    sql.query("SELECT CAST(1 AS DECIMAL(3,2,1))"),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /Expected DECIMAL\(precision, scale\)/,
    },
  );
  await assert.rejects(
    sql.query("SELECT CAST('2024-01-01' AS TIMESTAMP(10))"),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /Timestamp precision must be between 0 and 9/,
    },
  );
});

test('rejects unsupported CAST targets when the input has no rows', async () => {
  const sql = new SqlSession().register(
    'empty_values',
    memorySource([{ name: 'n', type: 'integer' }], []),
  );
  for (const expression of ['CAST(n AS nonsense)', 'TRY_CAST(n AS nonsense)']) {
    await assert.rejects(
      sql.query(`SELECT ${expression} FROM empty_values`),
      {
        sqlCode: 'UNSUPPORTED_FEATURE',
        message: /Unsupported CAST type: nonsense/,
      },
    );
  }
});

test('truncates timestamps by UTC calendar units and treats invalid units as null', async () => {
  const { columns, rows } = await new SqlSession()
    .query(`SELECT date_trunc('week', DATE '2026-11-29'),
    date_trunc('quarter', TIMESTAMP '2024-02-29 21:22:23.123456789'),
    date_trunc('microsecond', TIMESTAMP '1969-12-31 23:59:59.999999999'),
    date_trunc('day', TIMESTAMP WITH TIME ZONE '2026-11-29T00:01:00+01:00'),
    date_trunc('MM', '2024-02-29'), date_trunc('invalid', DATE '2024-02-29')`);
  assert.deepEqual(
    columns.map(({ type }) => type),
    [
      'timestamp',
      'timestamp',
      'timestamp',
      'timestamptz',
      'timestamp',
      'timestamp',
    ],
  );
  assert.deepEqual(rows, [
    [
      timestamp('2026-11-23T00:00:00'),
      timestamp('2024-01-01T00:00:00'),
      timestamp('1969-12-31T23:59:59.999999'),
      timestamp('2026-11-28T00:00:00Z'),
      timestamp('2024-02-01T00:00:00'),
      null,
    ],
  ]);
});

test('compares values with IS DISTINCT FROM and paginates SELECT and set queries with FETCH', async () => {
  const sql = new SqlSession();
  assert.deepEqual(
    (
      await sql.query(
        'SELECT NULL IS DISTINCT FROM NULL, 1 IS NOT DISTINCT FROM ' +
          'NULL,\n' +
          '    NULL IS DISTINCT FROM 1, 1 IS NOT DISTINCT FROM 1.0, ' +
          'NOT 1 IS DISTINCT FROM 1,\n' +
          "    'a' || 'b' IS NOT DISTINCT FROM 'ab' AND true",
      )
    ).rows,
    [[false, false, true, true, true, true]],
  );
  assert.deepEqual(
    (
      await sql.query(`SELECT x FROM (VALUES (3), (1), (2)) t(x)
    ORDER BY x OFFSET 1 ROWS FETCH NEXT ROW ONLY`)
    ).rows,
    [[2]],
  );
  assert.deepEqual(
    (
      await sql.query(
        `SELECT 3 UNION ALL SELECT 1 UNION ALL SELECT 2
    ORDER BY 1 FETCH FIRST $1 ROWS ONLY`,
        { parameters: [2] },
      )
    ).rows,
    [[1], [2]],
  );
  await assert.rejects(
    sql.query('SELECT 1 LIMIT ALL FETCH NEXT ROW ONLY'),
    /Use either FETCH or LIMIT/,
  );
});

test('keeps only the requested ordered page and preserves encounter order for ties', async () => {
  const data = Array.from({ length: 500 }, (_, id) => [
    id,
    id % 7 === 0 ? null : (id * 43) % 23,
  ]);
  const sql = new SqlSession().register(
    'scores',
    memorySource(
      [
        { name: 'id', type: 'integer' },
        { name: 'score', type: 'integer' },
      ],
      data,
      19,
    ),
  );
  const statement = 'SELECT id FROM scores ORDER BY score DESC NULLS FIRST';
  const full = (await sql.query(statement)).rows;
  for (const [offset, limit] of [
    [0, 1],
    [5, 8],
    [70, 6],
    [485, 40],
    [499, 0],
  ] satisfies [number, number][]) {
    const page = statement + ' LIMIT $1 OFFSET $2';
    const options = { parameters: [limit, offset] };
    assert.deepEqual(
      (await sql.query(page, options)).rows,
      full.slice(offset, offset + limit),
    );
    const plan = await sql.explain(page, options);
    assert.equal(plan.inputs?.[0]?.operator, 'TopN');
    assert.equal(plan.inputs?.[0]?.detail, `retain ${offset + limit}`);
  }
  assert.equal((await sql.explain(statement)).operator, 'Sort');
});

test('merges bounded scan partitions using hidden sort keys and stable ties before pagination', async () => {
  const samples = [
    { id: [1, 2, 3, 4, 5], score: [7, 9, 9, 6, 5] },
    { id: [6, 7, 8, 9, 10], score: [9, 10, 9, null, 11] },
  ];
  const columns: readonly IcebergColumn[] = [
    { name: 'id', type: 'integer', icebergType: 'int' },
    { name: 'score', type: 'integer', icebergType: 'int' },
  ];
  let runs = 0;
  const provider: TableProviderWithCapabilities = {
    ...memorySource(
      columns,
      samples.flatMap(({ id, score }) =>
        id.map((value, index) => [
          value,
          requireValue(score[index], 'Missing score'),
        ]),
      ),
    ),
    exposesDecimalCoefficients: true,
    async runColumnPartitions<T>(
      request: ScanRequest,
      program: URL,
      input: unknown,
    ) {
      assert.equal(program.pathname.split('/').pop(), 'top-n-partition.ts');
      assert.deepEqual(
        request.columns.map(({ name }) => name),
        ['id', 'score'],
      );
      runs++;
      request.telemetry?.partitionRows?.(10n);
      const run = await loadPartitionProgram<T>(program);
      return Promise.all(
        samples.map((columns) =>
          run(
            (async function* () {
              yield { rowCount: columns.id.length, columns };
            })(),
            input,
          ),
        ),
      );
    },
  };
  const sql = new SqlSession({
    limits: { maxWorkingMemoryBytes: null },
  }).register('scores', provider);
  const statement =
    'SELECT id + 100 AS result FROM scores ORDER BY score DESC ' +
    'NULLS FIRST LIMIT 5 OFFSET 1';
  assert.deepEqual((await sql.query(statement)).rows, [
    [110],
    [107],
    [102],
    [103],
    [106],
  ]);
  assert.equal(runs, 1);
  const plan = await sql.explainAnalyze(statement);
  assert.equal(runs, 2);
  assert.equal(plan.outputRows, 5n);
  const topN = plan.inputs?.[0];
  assert.equal(topN?.outputRows, 6n);
  assert.equal(topN?.inputs?.[0]?.outputRows, 10n);
  assert.equal(topN?.inputs?.[0]?.inputs?.[0]?.outputRows, 10n);

  const id: Expr = { type: 'ref', name: 'id' };
  const visibleColumns: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer', icebergType: 'int' },
  ];
  const visibleKey = await runTopNPartition((async function* () {
    yield { rowCount: 3, columns: { id: [3, 1, 2] } };
  })(), {
    columns: visibleColumns,
    parameters: [],
    projections: [id],
    orderItems: [{ by: id }],
    orderSlots: [0],
    capacity: 2,
  });
  assert.deepEqual(visibleKey.map(({ row }) => row), [[1], [2]]);

  const label: Expr = { type: 'ref', name: 'label' };
  const projectedColumns: readonly ScopeColumn[] = [
    ...visibleColumns,
    { name: 'label', type: 'string', icebergType: 'string' },
  ];
  const labels = ['c', 'a', 'b', 'd'];
  Object.defineProperty(labels, 3, {
    get() { throw new Error('Read rejected Top-N payload'); },
  });
  const projectedRows = await runTopNPartition((async function* () {
    yield {
      rowCount: 4,
      columns: { id: [3, 1, 2, 4], label: labels },
    };
  })(), {
    columns: projectedColumns,
    parameters: [],
    projections: [id, label],
    orderItems: [{ by: id }],
    orderSlots: [0],
    capacity: 2,
  });
  assert.deepEqual(projectedRows.map(({ row }) => row), [
    [1, 'a'],
    [2, 'b'],
  ]);
});

test('skips column values outside an unordered page through derived projections', async () => {
  const reads: number[] = [];
  let closed = false;
  const sql = new SqlSession().register('events', {
    columns: [{ name: 'id', type: 'integer' }],
    async *scan() {
      try {
        for (let start = 0; start < 12; start += 4) {
          yield {
            rowCount: 4,
            vectors: [
              {
                get(row) {
                  reads.push(start + row);
                  return start + row;
                },
              },
            ],
          };
        }
      } finally {
        closed = true;
      }
    },
  });
  const page =
    'SELECT k FROM (SELECT id AS k FROM events) q LIMIT 2 OFFSET 5';
  assert.deepEqual((await sql.query(page)).rows, [[5], [6]]);
  assert.deepEqual(reads, [5, 6]);
  assert.equal(closed, true);
  reads.length = 0;
  closed = false;
  assert.equal((await sql.explainAnalyze(page)).outputRows, 2n);
  assert.deepEqual(reads, [5, 6]);
  assert.equal(closed, true);
});
