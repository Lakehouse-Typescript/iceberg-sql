import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SqlSession,
  decimal,
  icebergSource,
  memoryTable,
  timestamp,
} from '../../../src/index.ts';
import type {
  Column,
  IcebergField,
  SqlValue,
  TableProvider,
} from '../../../src/index.ts';
import type {
  IcebergScanOptions, ScanTelemetry,
} from '../../../src/table-source/source.ts';
import { requireValue } from '../../../src/shared/require-value.ts';
import { loadPartitionProgram } from '../../helpers/fixture-values.ts';

const list = (...elements: SqlValue[]) => ({ kind: 'list', elements });

function near(actual: SqlValue | undefined, expected: number): void {
  assert(typeof actual === 'number');
  assert(
    Math.abs(actual - expected) <= 1e-12 * Math.max(1, Math.abs(expected)),
    `Expected ${expected}, received ${actual}`,
  );
}

test('aggregates projected in-memory columns with the same exact and null semantics as rows', async () => {
  const columns: readonly Column[] = [
    { name: 'tag', type: 'string' },
    { name: 'quantity', type: 'bigint' },
    { name: 'price', type: 'decimal' },
  ];
  const wide = 9007199254740993n;
  const db = new SqlSession()
    .register(
      'items',
      memoryTable(
        columns,
        [
          ['west', wide, decimal('1.0')],
          ['east', null, null],
          ['west', 4n, decimal('1.250')],
          [null, -2n, decimal('0.50')],
          ['east', 7n, null],
        ],
        2,
      ),
    )
    .register('empty', memoryTable(columns, []));
  const source =
    'SELECT tag, count(*), count(q), sum(q), avg(q), min(q), ' +
    'max(q), sum(price) ' +
    'FROM (SELECT tag, quantity AS q, price FROM items) t';
  const suffix = 'GROUP BY tag ORDER BY tag';
  const batchResult = await db.query(`${source} ${suffix}`);
  const rowQuery =
    'WITH buffered AS (SELECT * FROM items) ' +
    source.replace('FROM items', 'FROM buffered');
  assert.deepEqual(batchResult, await db.query(`${rowQuery} ${suffix}`));
  assert.deepEqual(batchResult.rows, [
    [null, 1n, 1n, -2n, -2, -2n, -2n, decimal('0.50')],
    ['east', 2n, 1n, 7n, 7, 7n, 7n, null],
    [
      'west',
      2n,
      2n,
      wide + 4n,
      Number(wide + 4n) / 2,
      4n,
      wide,
      decimal('2.250'),
    ],
  ]);
  assert.deepEqual((await db.query('SELECT count(*) FROM items')).rows, [
    [5n],
  ]);
  assert.deepEqual(
    (await db.query('SELECT count(*), sum(quantity), avg(price) FROM empty'))
      .rows,
    [[0n, null, null]],
  );

  db.register(
    'integers',
    memoryTable(
      [{ name: 'v', type: 'integer' }],
      [[Number.MAX_SAFE_INTEGER], [2], [-Number.MAX_SAFE_INTEGER]],
      2,
    ),
  );
  assert.deepEqual(
    (await db.query('SELECT sum(v), avg(v) FROM integers')).rows,
    [[2n, 2 / 3]],
  );
  assert.deepEqual(
    (await db.query('SELECT sum(v) OVER () FROM integers')).rows,
    [[2n], [2n], [2n]],
  );
});

test('evaluates residual predicates before reading decimal coefficients for aggregates', async () => {
  const columns: readonly Column[] = [
    { name: 'id', type: 'integer' },
    { name: 'amount', type: 'decimal', icebergType: 'decimal(8,2)' },
  ];
  const ids = [1, 2, null, 4];
  const amounts = [100n, 250n, 1_000n, 450n];
  const reads: number[] = [];
  const db = new SqlSession().register('items', {
    columns,
    exposesDecimalCoefficients: true,
    async *scan({ columns }) {
      yield {
        rowCount: ids.length,
        vectors: columns.map(({ name }) =>
          name === 'id'
            ? {
                get: (index) =>
                  requireValue(ids[index], 'Missing fixture ID'),
              }
            : {
                get: (index) =>
                  decimal(
                    requireValue(amounts[index], 'Missing fixture amount'),
                    2,
                  ),
                decimalCoefficient(index) {
                  reads.push(index);
                  return requireValue(
                    amounts[index],
                    'Missing fixture amount',
                  );
                },
              },
        ),
      };
    },
    async runColumnPartitions() {
      assert.fail('The partition program would skip the residual predicate');
    },
  });
  const query = 'SELECT count(*), sum(amount) FROM items WHERE id % 2 = 0';
  assert.deepEqual((await db.query(query)).rows, [[2n, decimal('7.00')]]);
  assert.deepEqual(reads, [1, 3]);
  const plan = await db.explainAnalyze(query);
  const filter = plan.inputs?.[0]?.inputs?.[0];
  assert.equal(filter?.operator, 'Filter');
  assert.equal(filter.outputRows, 2n);
  assert.equal(filter.inputs?.[0]?.outputRows, 4n);
});

test('column aggregates preserve exact decimal totals and share counts across batches', async () => {
  const columns: readonly Column[] = [
    { name: 'tag', type: 'string' },
    { name: 'price', type: 'decimal', icebergType: 'decimal(20,2)' },
  ];
  const table: TableProvider = {
    columns,
    exposesDecimalCoefficients: true,
    async *scan({ columns: requested }) {
      for (const [tag, price] of [
        ['a', 9007199254740993n],
        ['a', 2n],
        ['b', null],
      ] satisfies [string, bigint | null][]) {
        yield {
          rowCount: 1,
          vectors: requested.map(({ name }) =>
            name === 'tag'
              ? { get: () => tag }
              : {
                  get: () => (price === null ? null : decimal(price, 2)),
                  decimalCoefficient: () => price,
                },
          ),
        };
      }
    },
  };
  const query =
    'SELECT tag, sum(price * 1.01), avg(price * 1.01), ' +
    'count(*) FROM t GROUP BY tag ORDER BY tag';
  const column = new SqlSession().register('t', table);
  const row = new SqlSession().register('t', {
    ...table,
    exposesDecimalCoefficients: false,
  });
  assert.deepEqual(await column.query(query), await row.query(query));
  assert.deepEqual((await column.query(query)).rows[1], [
    'b',
    null,
    null,
    1n,
  ]);
});

test('column aggregates keep totals and products exact past the safe integer range', async () => {
  const amount = 999999999999999n;
  const sql = new SqlSession().register('t', {
    columns: [
      { name: 'amount', type: 'decimal', icebergType: 'decimal(15,2)' },
    ],
    exposesDecimalCoefficients: true,
    async *scan() {
      yield {
        rowCount: 12,
        vectors: [
          {
            get: () => decimal(amount, 2),
            decimalCoefficient: () => amount,
          },
        ],
      };
    },
  });
  assert.deepEqual(
    (await sql.query('SELECT sum(amount), sum(amount * 123.45) FROM t'))
      .rows,
    [[decimal(12n * amount, 2), decimal(12n * amount * 12345n, 4)]],
  );
});

test('merges exact partial column aggregates across scan partitions', async () => {
  const fields: readonly IcebergField[] = [
    { name: 'tag', type: 'string', distinctValues: 2 },
    { name: 'amount', type: 'decimal(16,2)' },
  ];
  const sql = new SqlSession().register(
    't',
    icebergSource(
      {
        schema: {
          fields: [
            requireValue(fields[0], 'Missing fixture field'),
            { name: 'amount', type: 'decimal(16, 2)' },
          ],
        },
        exactColumnPredicates: true,
        scanColumns() {
          assert.fail('Expected partitioned execution');
        },
        async runLocalColumnPartitions<T>(
          request: IcebergScanOptions,
          program: URL,
          input: unknown,
          observers?: ScanTelemetry,
        ): Promise<readonly T[]> {
          assert.equal(request.decimalRepresentation, 'coefficient');
          observers?.partitionRows?.(4n);
          observers?.readObserver('data.parquet', 150);
          observers?.dataFileObserver('data.parquet');
          const run = await loadPartitionProgram<T>(program);
          async function* first() {
            yield {
              rowCount: 2,
              columns: {
                tag: ['a', 'b'],
                amount: [9007199254740993n, null],
              },
            };
          }
          async function* second() {
            yield {
              rowCount: 2,
              columns: { tag: ['a', 'b'], amount: [3n, null] },
            };
          }
          return [await run(first(), input), await run(second(), input)];
        },
      },
      fields,
    ),
  );
  const query = 'SELECT tag, sum(amount), avg(amount), count(*) FROM t ' +
    'GROUP BY tag ORDER BY tag';
  const { rows } = await sql.query(query);
  assert.deepEqual(rows[0], [
    'a',
    decimal('90071992547409.96'),
    decimal('45035996273704.980000'),
    2n,
  ]);
  assert.deepEqual(rows[1], ['b', null, null, 2n]);
  const plan = (await sql.query(`EXPLAIN ANALYZE ${query}`)).rows;
  const scan = plan.find((row) => row[1] === 'Scan');
  assert.equal(scan?.[4], 4n);
  assert.equal(scan?.[6], 1n);
  assert.equal(scan?.[8], 150n);
});

test('returns the empty global decimal aggregate when no files are planned', async () => {
  const fields: readonly IcebergField[] = [
    { name: 'amount', type: 'decimal(20,2)' },
  ];
  let scans = 0;
  let partitions = 0;
  const sql = new SqlSession().register(
    't',
    icebergSource(
      {
        schema: { fields },
        exactColumnPredicates: true,
        scanColumns() {
          scans++;
          throw new Error('The pruned table must not be scanned');
        },
        async runLocalColumnPartitions() {
          partitions++;
          return [];
        },
      },
      fields,
    ),
  );

  assert.deepEqual(
    await sql.query('SELECT SUM(amount), COUNT(*) FROM t'),
    {
      columns: [
        { name: 'sum(amount)', type: 'decimal', icebergType: 'decimal(30,2)' },
        { name: 'count_star()', type: 'bigint' },
      ],
      rows: [[null, 0n]],
    },
  );
  assert.equal(partitions, 1);
  assert.equal(scans, 0);
});

test('merges ordered groups at partition boundaries before applying HAVING', async () => {
  const fields: readonly IcebergField[] = [
    { name: 'id', type: 'long', distinctValues: 100_000 },
    { name: 'amount', type: 'decimal(15,2)' },
  ];
  const parts: readonly (readonly SqlValue[][])[] = [
    [
      [1n, 100n],
      [2n, 310n],
    ],
    [
      [2n, 400n],
      [3n, 200n],
      [4n, 900n],
      [5n, 100n],
    ],
  ];
  const query =
    'SELECT id, sum(amount) FROM t GROUP BY id HAVING ' +
    'sum(amount) > 6 ORDER BY id';
  for (const reordered of [false, true]) {
    const scans = reordered ? parts.toReversed() : parts;
    const batches = async function* (index: number) {
      const rows = requireValue(scans[index], 'Missing fixture partition');
      yield {
        rowCount: rows.length,
        columns: {
          id: rows.map(([id]) => id),
          amount: rows.map(([, amount]) => amount),
        },
      };
    };
    let fallback = false;
    const sql = new SqlSession().register(
      't',
      icebergSource(
        {
          schema: { fields },
          exactColumnPredicates: true,
          async *scanColumns() {
            fallback = true;
            yield* batches(0);
            yield* batches(1);
          },
          async runLocalColumnPartitions<T>(
            _request: IcebergScanOptions,
            program: URL,
            input: unknown,
          ): Promise<readonly T[]> {
            const run = await loadPartitionProgram<T>(program);
            return [
              await run(batches(0), input),
              await run(batches(1), input),
            ];
          },
        },
        fields,
      ),
    );
    assert.deepEqual((await sql.query(query)).rows, [
      [2n, decimal('7.10')],
      [4n, decimal('9.00')],
    ]);
    assert.equal(fallback, reordered);
  }
});

test('counts filtered right matches per left row before grouping a left join', async () => {
  const fields: readonly IcebergField[] = [
    { name: 'customer', type: 'long' },
    { name: 'amount', type: 'long' },
    { name: 'note', type: 'string' },
    { name: 'id', type: 'long', required: true },
  ];
  const wide = 9007199254740993n;
  const parts: readonly (readonly SqlValue[][])[] = [
    [
      [wide, 1n, 'sale', 1n],
      [wide, null, 'sale', 2n],
      [2n, 3n, 'cancelled', 3n],
    ],
    [
      [wide, 4n, 'sale', 4n],
      [2n, 5n, null, 5n],
      [null, 6n, 'sale', 6n],
    ],
  ];
  const batches = async function* (
    index: number,
    columns: readonly string[],
  ) {
    const rows = requireValue(parts[index], 'Missing fixture partition');
    yield {
      rowCount: rows.length,
      columns: Object.fromEntries(
        columns.map((name) => [
          name,
          rows.map(
            (row) => row[fields.findIndex((field) => field.name === name)],
          ),
        ]),
      ),
    };
  };
  let runs = 0;
  const sql = new SqlSession().register(
    'orders',
    icebergSource(
      {
        schema: { fields },
        exactColumnPredicates: true,
        async *scanColumns({ columns }) {
          yield* batches(0, columns);
          yield* batches(1, columns);
        },
        async runLocalColumnPartitions<T>(
          { columns }: IcebergScanOptions,
          program: URL,
          input: unknown,
        ): Promise<readonly T[]> {
          runs++;
          const run = await loadPartitionProgram<T>(program);
          return [
            await run(batches(0, columns), input),
            await run(batches(1, columns), input),
          ];
        },
      },
      fields,
    ),
  );
  const query =
    'SELECT c.customer, count(o.amount) FROM (VALUES (' +
    `${wide}` +
    '), (' +
    `${wide}` +
    '), (2), (NULL)) AS c(customer)\n' +
    '    LEFT JOIN orders o ON c.customer = o.customer AND ' +
    "o.note NOT LIKE 'cancel%'\n" +
    '    GROUP BY c.customer ORDER BY c.customer NULLS LAST';
  assert.deepEqual((await sql.query(query)).rows, [
    [2n, 0n],
    [wide, 4n],
    [null, 0n],
  ]);
  const coverage = query.replace(
    'count(o.amount)',
    'count(*) - count(o.id), count(o.id)',
  );
  assert.deepEqual((await sql.query(coverage)).rows, [
    [2n, 1n, 0n],
    [wide, 0n, 6n],
    [null, 1n, 0n],
  ]);
  assert.equal(runs, 2);
  const nullable = query.replace(
    'count(o.amount)',
    'count(*), count(o.amount)',
  );
  assert.deepEqual((await sql.query(nullable)).rows, [
    [2n, 1n, 0n],
    [wide, 6n, 4n],
    [null, 1n, 0n],
  ]);
  assert.equal(runs, 2);
});

test('counts tuples and boolean predicates with SQL null and DISTINCT semantics', async () => {
  const sql = new SqlSession();
  const source = `FROM (VALUES (1, 2, true), (1, 2, true), (1, 3, false),
    (NULL, 2, true), (2, NULL, NULL), (NULL, NULL, NULL)) t(a, b, flag)`;
  const result = await sql.query(
    'SELECT count(*), count(a,b), count(DISTINCT a,b), ' +
      'count_if(flag),\n' +
      '    count_if(DISTINCT flag), every(flag), some(flag), ' +
      'bool_and(flag), bool_or(flag), count(*) FILTER (WHERE ' +
      'flag) ' +
      `${source}`,
  );
  assert.deepEqual(result.rows, [
    [6n, 3n, 2n, 3n, 1n, false, true, false, true, 3n],
  ]);
  assert.deepEqual(
    (
      await sql.query(
        'SELECT count(a,b), count_if(flag), every(flag), any(flag) ' +
          `${source}` +
          ' WHERE FALSE',
      )
    ).rows,
    [[0n, 0n, null, null]],
  );
  assert.deepEqual(
    (
      await sql.query(
        'SELECT count_if(flag), every(flag), any(flag) ' +
          `${source}` +
          ' WHERE flag IS NULL',
      )
    ).rows,
    [[0n, null, null]],
  );
});

test('factorized join aggregates match the budgeted row path', async () => {
  const leftColumns: readonly Column[] = [
    { name: 'join_id', type: 'integer' },
    { name: 'category', type: 'string' },
    { name: 'entity', type: 'string' },
  ];
  const rightColumns: readonly Column[] = [
    { name: 'join_id', type: 'integer' },
    { name: 'bucket', type: 'string' },
    { name: 'entity', type: 'string' },
  ];
  const leftRows: readonly SqlValue[][] = [
    [1, 'A', 'u1'],
    [1, 'A', 'u2'],
    [1, 'B', 'u1'],
    [1, 'B', null],
    [2, 'C', 'u3'],
    [null, 'N', 'u4'],
  ];
  const rightRows: readonly SqlValue[][] = [
    [1, 'X', 'p1'],
    [1, 'X', 'p1'],
    [1, 'Y', 'p2'],
    [2, 'Z', null],
    [2, 'Z', 'p3'],
    [null, 'N', 'p4'],
  ];
  const fast = new SqlSession()
    .register('left_side', memoryTable(leftColumns, leftRows))
    .register('right_side', memoryTable(rightColumns, rightRows))
    .register(
      'empty_side',
      memoryTable([{ name: 'join_id', type: 'integer' }], []),
    );
  const budgeted = new SqlSession({
    limits: { maxWorkingMemoryBytes: 1024 * 1024 },
  })
    .register('left_side', memoryTable(leftColumns, leftRows))
    .register('right_side', memoryTable(rightColumns, rightRows))
    .register(
      'empty_side',
      memoryTable([{ name: 'join_id', type: 'integer' }], []),
    );
  const source =
    ' FROM left_side AS l JOIN right_side AS r ON l.join_id = r.join_id ' +
    'GROUP BY l.category, r.bucket ORDER BY l.category, r.bucket';
  const queries = [
    {
      sql: 'SELECT l.category, r.bucket, count(*), ' +
        'count(DISTINCT l.entity)' + source,
      expected: [
        ['A', 'X', 4n, 2n],
        ['A', 'Y', 2n, 2n],
        ['B', 'X', 4n, 1n],
        ['B', 'Y', 2n, 1n],
        ['C', 'Z', 2n, 1n],
      ],
    },
    {
      sql: 'SELECT l.category, r.bucket, count(*), ' +
        'count(DISTINCT r.entity)' + source,
      expected: [
        ['A', 'X', 4n, 1n],
        ['A', 'Y', 2n, 1n],
        ['B', 'X', 4n, 1n],
        ['B', 'Y', 2n, 1n],
        ['C', 'Z', 2n, 1n],
      ],
    },
  ];
  for (const { sql, expected } of queries) {
    const optimized = await fast.query(sql);
    assert.deepEqual(optimized.rows, expected);
    assert.deepEqual((await budgeted.query(sql)).rows, optimized.rows);
  }
  const emptyJoin =
    'SELECT count(*), count(DISTINCT l.entity) ' +
    'FROM left_side AS l JOIN empty_side AS r ON l.join_id = r.join_id';
  assert.deepEqual((await fast.query(emptyJoin)).rows, [[0n, 0n]]);
  assert.deepEqual(
    (await budgeted.query(emptyJoin)).rows,
    (await fast.query(emptyJoin)).rows,
  );
});

test('collects, selects and combines integral inputs without losing exact values', async () => {
  const sql = new SqlSession();
  const source =
    'FROM (VALUES (NULL, -1, NULL), (9007199254740993, 2, ' +
    "'blue'), (3, 3, 'red'),\n" +
    "    (3, 3, 'blue'), (5, NULL, NULL)) t(a, b, label)";
  const result = await sql.query(
    'SELECT bit_and(a), bit_or(a), bit_xor(a), bit_or(b),\n' +
      '    min_by(a,b), max_by(a,b), first(label), ' +
      'first_value(label,true), last_value(label) IGNORE NULLS,\n' +
      '    last(label), any_value(label,true) IS NOT NULL, ' +
      'array_agg(label), collect_set(label), ' +
      'collect_list(DISTINCT label) ' +
      `${source}`,
  );
  assert.deepEqual(result.rows[0]?.slice(0, 8), [
    1n,
    9007199254740999n,
    9007199254740996n,
    -1,
    null,
    3n,
    null,
    'blue',
  ]);
  assert(['red', 'blue'].includes(String(result.rows[0]?.[8])));
  assert.equal(result.rows[0]?.[9], null);
  assert.equal(result.rows[0]?.[10], true);
  for (const [index, expected] of [
    [11, ['blue', 'blue', 'red']],
    [12, ['blue', 'red']],
    [13, ['blue', 'red']],
  ] satisfies [number, string[]][]) {
    const value: SqlValue | undefined = result.rows[0]?.[index];
    assert(value && typeof value === 'object' && value.kind === 'list');
    assert.deepEqual(value.elements.toSorted(), expected);
  }
  assert.deepEqual(
    (
      await sql.query(
        'SELECT bit_and(a), collect_list(label), ' +
          'collect_set(label), min_by(a,b) ' +
          `${source}` +
          ' WHERE false',
      )
    ).rows,
    [[null, list(), list(), null]],
  );
  const precise = await sql.query(
    `SELECT first(TIMESTAMP '2024-01-01 00:00:00.000000001') AS seen`,
  );
  assert.equal(precise.columns[0]?.icebergType, 'timestamp_ns');
  assert.deepEqual(precise.rows, [
    [timestamp('2024-01-01T00:00:00.000000001')],
  ]);
});

test('computes centered statistical moments and regression with pairwise null exclusion', async () => {
  const sql = new SqlSession();
  const result = await sql.query(
    'SELECT variance(x), var_pop(x), stddev(x), stddev_pop(x), ' +
      'covar_pop(x,y),\n' +
      '    covar_samp(x,y), corr(x,y), regr_count(y,x), ' +
      'regr_avgx(y,x), regr_avgy(y,x),\n' +
      '    regr_slope(y,x), regr_intercept(y,x), regr_r2(y,x), ' +
      'regr_sxx(y,x), regr_sxy(y,x), regr_syy(y,x)\n' +
      '    FROM (VALUES (1,2), (2,4), (3,NULL), (NULL,6), (4,8)) ' +
      't(x,y)',
  );
  const expected = [
    5 / 3,
    1.25,
    Math.sqrt(5 / 3),
    Math.sqrt(1.25),
    28 / 9,
    14 / 3,
    1,
    3n,
    7 / 3,
    14 / 3,
    2,
    0,
    1,
    14 / 3,
    28 / 3,
    56 / 3,
  ];
  for (const [i, value] of expected.entries()) {
    if (typeof value === 'bigint') {
      assert.equal(result.rows[0]?.[i], value);
    } else {
      near(result.rows[0]?.[i], value);
    }
  }
  assert.deepEqual(
    (
      await sql.query(
        'SELECT var_pop(x), var_samp(x), covar_pop(x,x), ' +
          'covar_samp(x,x), corr(x,x), regr_slope(x,x)\n' +
          '    FROM (VALUES (1)) t(x)',
      )
    ).rows,
    [[0, null, 0, null, null, null]],
  );
  const centered = await sql.query(
    'SELECT var_pop(v), skewness(v), kurtosis(v), ' +
      'regr_r2(5,v), regr_r2(v,5)\n' +
      '    FROM (VALUES (1000000000001), (1000000000002), ' +
      '(1000000000003), (1000000000004)) t(v)',
  );
  near(centered.rows[0]?.[0], 1.25);
  near(centered.rows[0]?.[1], 0);
  near(centered.rows[0]?.[2], -1.36);
  assert.deepEqual(centered.rows[0]?.slice(3), [1, null]);
  await assert.rejects(
    sql.query('SELECT corr(v, 5) FROM (VALUES (1), (2)) t(v)'),
    /Division by zero/,
  );
});

test('merges moving window states in frame order', async () => {
  const sql = new SqlSession();
  const result = await sql.query(
    'SELECT id, collect_list(v) OVER w, collect_set(v) OVER w,\n' +
      '    first_value(v) IGNORE NULLS OVER w, last_value(v) ' +
      'OVER w, var_pop(v) OVER w, skewness(v) OVER w, ' +
      'count(id,v) OVER w\n' +
      '    FROM (VALUES (1,1), (2,NULL), (3,10), (4,5), (5,5)) ' +
      't(id,v)\n' +
      '    WINDOW w AS (ORDER BY id ROWS BETWEEN 2 PRECEDING AND ' +
      'CURRENT ROW) ORDER BY id',
  );
  assert.deepEqual(
    result.rows.map((row) => [row[0], row[1], row[3], row[4], row[7]]),
    [
      [1, list(1), 1, 1, 1n],
      [2, list(1), 1, null, 1n],
      [3, list(1, 10), 1, 10, 2n],
      [4, list(10, 5), 10, 5, 2n],
      [5, list(10, 5, 5), 10, 5, 3n],
    ],
  );
  assert.deepEqual(
    result.rows.map((row) => {
      const value = row[2];
      assert(value && typeof value === 'object' && value.kind === 'list');
      return value.elements.map(Number).toSorted((a, b) => a - b);
    }),
    [[1], [1], [1, 10], [5, 10], [5, 10]],
  );
  near(result.rows[4]?.[5], 50 / 9);
  near(result.rows[4]?.[6], Math.SQRT1_2);
  const whole = await sql.query(
    'SELECT v, skewness(v) OVER () AS skew, kurtosis(v) OVER ' +
      '() AS tails\n' +
      '    FROM (VALUES (-10), (-20), (100), (1000)) t(v) ORDER ' +
      'BY v',
  );
  const grouped = await sql.query(
    'SELECT skewness(v), kurtosis(v) FROM (VALUES (-10), ' +
      '(-20), (100), (1000)) t(v)',
  );
  for (const [, skew, tails] of whole.rows) {
    near(skew, Number(grouped.rows[0]?.[0]));
    near(tails, Number(grouped.rows[0]?.[1]));
  }
});

test('rejects invalid aggregate signatures and window DISTINCT during planning', async () => {
  const sql = new SqlSession();
  await assert.rejects(sql.query('SELECT count_if(1)'), /expects a boolean/);
  await assert.rejects(sql.query('SELECT corr(1)'), /Invalid arguments/);
  await assert.rejects(
    sql.query("SELECT var_pop('text')"),
    /expects numeric/,
  );
  await assert.rejects(
    sql.query('SELECT bit_and(1.1)'),
    /expects an integer/,
  );
  await assert.rejects(
    sql.query('SELECT count(*) FILTER (WHERE 1)'),
    /expects a boolean predicate/,
  );
  await assert.rejects(
    sql.query('SELECT first(v, v > 0) FROM (VALUES (1)) t(v)'),
    /constant boolean/,
  );
  await assert.rejects(
    sql.query('SELECT count(DISTINCT v) OVER () FROM (VALUES (1)) t(v)'),
    /non-DISTINCT/,
  );
});
