import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decimal,
  formatTimestamp,
  memorySource,
  SqlSession,
  timestamp,
} from '../../../src/index.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import type { Expr } from '../../../src/parser/ast.ts';
import type {
  Evaluate,
  ExpressionContext,
} from '../../../src/expression/expression.ts';
import type {
  SubqueryExpression,
} from '../../../src/expression/expression-context.ts';
import {
  prepareFrameAggregate,
} from '../../../src/query/aggregate/aggregate.ts';
import { frameEdge } from '../../../src/query/window/window-frame.ts';
import {
  prepareWindows,
  windowCalls,
  windowsByName,
} from '../../../src/query/window/window.ts';
import { operation } from '../../../src/query/window/window-operation.ts';
import type { SqlRow } from '../../../src/values/values.ts';

test('requires ordering for ranking windows and accepts aggregate filters', async () => {
  const sql = new SqlSession();
  for (const call of ['ROW_NUMBER()', 'RANK()', 'CUME_DIST()', 'NTILE(2)']) {
    await assert.rejects(
      sql.query(`SELECT ${call} OVER () FROM VALUES (1) AS t(x)`),
      /requires window ORDER BY/,
    );
  }
  const result = await sql.query(
    'SELECT COUNT(*) FILTER (WHERE x = 1) OVER () ' +
      'FROM VALUES (1), (2) AS t(x)',
  );
  assert.deepEqual(result.rows, [[1n], [1n]]);
});

test('prepares scalar subqueries in window aggregate arguments', async () => {
  const db = new SqlSession().register(
    'window_values',
    memorySource(
      [{ name: 'value', type: 'integer' }],
      [[1], [2]],
      1,
    ),
  );
  const result = await db.query(
    'SELECT SUM(value + (SELECT 1)) OVER (), ' +
      'LEAD(value, (SELECT 1), (SELECT 0)) OVER (ORDER BY value), ' +
      'LAG(value, (SELECT 1), (SELECT 0)) OVER (ORDER BY value) ' +
      'FROM window_values',
  );

  assert.deepEqual(result.rows, [[5n, 2, 0], [5n, 0, 1]]);
});

test('first_value respects its ordered prefix frame with filters and nulls', async () => {
  const sql = new SqlSession();
  const result = await sql.query(
    'SELECT id, first_value(v) IGNORE NULLS OVER (ORDER BY id), ' +
      'first_value(v) FILTER (WHERE id >= 3) OVER (ORDER BY id) ' +
      'FROM (VALUES (1, NULL), (2, NULL), (3, 7), (4, 9)) t(id, v) ' +
      'ORDER BY id',
  );
  assert.deepEqual(result.rows, [
    [1, null, null],
    [2, null, null],
    [3, 7, 7],
    [4, 7, 7],
  ]);
});

test('compares RANGE and ROWS frames across descending peers and NULLs', async () => {
  const db = new SqlSession().register(
    'scores',
    memorySource(
      [
        { name: 'id', type: 'integer' },
        { name: 'score', type: 'integer' },
      ],
      [
        [1, 1],
        [2, 2],
        [3, 4],
        [4, 4],
        [5, 5],
        [6, null],
      ],
    ),
  );
  const result = await db.query(
    'SELECT id, DENSE_RANK() OVER (ORDER BY score DESC NULLS LAST) AS rank,\n' +
      '    SUM(score) OVER (ORDER BY score DESC NULLS LAST RANGE BETWEEN ' +
      '1 PRECEDING AND ' +
      'CURRENT ROW) AS by_value,\n' +
      '    COUNT(*) OVER (ORDER BY score DESC NULLS LAST ROWS BETWEEN ' +
      '1 FOLLOWING AND 2 ' +
      'FOLLOWING) AS following_rows,\n' +
      '    NTILE(4) OVER (ORDER BY id) AS tile\n' +
      '    FROM scores ORDER BY id',
  );
  assert.deepEqual(
    result.columns.map(({ type }) => type),
    ['integer', 'integer', 'bigint', 'bigint', 'integer'],
  );
  assert.deepEqual(result.rows, [
    [1, 4, 3n, 1n, 1],
    [2, 3, 2n, 2n, 1],
    [3, 2, 13n, 2n, 2],
    [4, 2, 13n, 2n, 2],
    [5, 1, 5n, 2n, 3],
    [6, 5, null, 0n, 4],
  ]);
});

test('evaluates RANGE following bounds in both sort directions', async () => {
  const sql = new SqlSession();
  const { rows } = await sql.query(`
    SELECT x,
      SUM(x) OVER (ORDER BY x RANGE BETWEEN CURRENT ROW AND 1 FOLLOWING),
      SUM(x) OVER (ORDER BY x DESC RANGE BETWEEN CURRENT ROW AND 1 FOLLOWING)
    FROM VALUES (1), (2), (3) AS t(x) ORDER BY x
  `);
  assert.deepEqual(rows, [[1, 3n, 1n], [2, 5n, 3n], [3, 3n, 5n]]);
});

test('uses both peer edges for RANGE CURRENT ROW bounds', async () => {
  const { rows } = await new SqlSession().query(`
    SELECT x, SUM(x) OVER (
      ORDER BY x RANGE BETWEEN CURRENT ROW AND CURRENT ROW
    )
    FROM VALUES (1), (2), (2), (3) AS t(x) ORDER BY x
  `);
  assert.deepEqual(rows, [[1, 1n], [2, 4n], [2, 4n], [3, 3n]]);
  assert.equal(
    frameEdge('range', { type: 'current' }, true, 0, [2, 4], [], []),
    2,
  );
  assert.equal(
    frameEdge('range', { type: 'current' }, false, 0, [2, 4], [], []),
    4,
  );
  assert.equal(
    frameEdge(
      'range', { type: 'preceding', offset: 1, resultType: 'integer' },
      true, 0, [2, 4], [{ order: [null] }], [],
    ),
    2,
  );
  assert.equal(
    frameEdge(
      'range', { type: 'preceding', offset: 1, resultType: 'integer' },
      false, 0, [2, 4], [{ order: [null] }], [],
    ),
    4,
  );
});

test('computes windows over grouped rows and preserves exact timestamp literals', async () => {
  const db = new SqlSession().register(
    'groups',
    memorySource(
      [
        { name: 'name', type: 'string' },
        { name: 'amount', type: 'decimal' },
      ],
      [
        ['a', decimal('1.10')],
        ['a', decimal('2.20')],
        ['b', decimal('0.05')],
      ],
    ),
  );
  const result =
    await db.query(`SELECT name, SUM(SUM(amount)) OVER (ORDER BY name) AS total,
    EXTRACT(SECOND FROM TIMESTAMP '1969-12-31T23:59:59.999999999') AS seconds
    FROM groups GROUP BY name ORDER BY name`);
  assert.deepEqual(result.rows, [
    ['a', decimal('3.30'), decimal('59.999999')],
    ['b', decimal('3.35'), decimal('59.999999')],
  ]);
  assert.equal(
    formatTimestamp(timestamp('1970-01-01T00:59:59.999999999+01:00')),
    '1969-12-31T23:59:59.999999999Z',
  );
});

test('keeps row numbers and input order when bounding a partitioned ranking', async () => {
  const db = new SqlSession().register(
    'scores',
    memorySource(
      [
        { name: 'id', type: 'integer' },
        { name: 'team', type: 'string' },
        { name: 'score', type: 'integer' },
      ],
      [
        [1, 'a', 7],
        [2, 'a', 9],
        [3, 'b', 2],
        [4, 'a', 9],
        [5, 'b', 3],
        [6, 'b', null],
      ],
      2,
    ),
  );
  const ranked = `WITH ranked AS (SELECT id, ROW_NUMBER() OVER (
    PARTITION BY team ORDER BY score DESC NULLS LAST
  ) AS position FROM scores)`;
  assert.deepEqual(
    (
      await db.query(
        `${ranked} SELECT id, position FROM ranked WHERE position < 3`,
      )
    ).rows,
    [
      [2, 1],
      [3, 2],
      [4, 2],
      [5, 1],
    ],
  );
  assert.deepEqual(
    (await db.query(`${ranked} SELECT id FROM ranked WHERE position = 2`))
      .rows,
    [[3], [4]],
  );
  assert.deepEqual(
    (
      await db.query(`${ranked} SELECT a.id, b.position FROM ranked a
    JOIN ranked b ON a.id + 1 = b.id WHERE a.position = 1 ORDER BY a.id`)
    ).rows,
    [
      [2, 2],
      [5, 3],
    ],
  );
});

test('validates explicit and inherited window frames by function', async () => {
  const sql = new SqlSession();
  const input = 'FROM VALUES (1), (2) AS t(x)';
  for (const call of ['ROW_NUMBER()', 'RANK()', 'DENSE_RANK()',
    'PERCENT_RANK()', 'NTILE(2)']) {
    await assert.rejects(
      sql.explain(`SELECT ${call} OVER w ${input} WINDOW w AS
        (ORDER BY x ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)`),
      { sqlCode: 'INVALID_ARGUMENT', message: /requires ROWS BETWEEN/ },
    );
  }
  await assert.rejects(
    sql.explain(`SELECT CUME_DIST() OVER
      (ORDER BY x ROWS UNBOUNDED PRECEDING) ${input}`),
    { sqlCode: 'INVALID_ARGUMENT', message: /requires RANGE BETWEEN/ },
  );
  for (const frame of [
    'ROWS BETWEEN 2 FOLLOWING AND 1 FOLLOWING',
    'ROWS BETWEEN UNBOUNDED FOLLOWING AND CURRENT ROW',
    'ROWS BETWEEN CURRENT ROW AND UNBOUNDED PRECEDING',
    'ROWS BETWEEN -1 PRECEDING AND CURRENT ROW',
    'ROWS BETWEEN 1.5 PRECEDING AND CURRENT ROW',
  ]) {
    await assert.rejects(
      sql.explain(`SELECT SUM(x) OVER (ORDER BY x ${frame}) ${input}`),
      { sqlCode: 'INVALID_ARGUMENT' },
    );
  }
  await assert.rejects(
    sql.explain(`SELECT SUM(x) OVER (ORDER BY x RANGE BETWEEN -1 PRECEDING
      AND CURRENT ROW) ${input}`),
    { sqlCode: 'INVALID_ARGUMENT', message: /RANGE offset/ },
  );
  await assert.rejects(
    sql.explain(`SELECT SUM(x) OVER (ORDER BY x RANGE BETWEEN
      INTERVAL -1 SECOND PRECEDING AND CURRENT ROW) ${input}`),
    { sqlCode: 'INVALID_ARGUMENT', message: /RANGE offset/ },
  );
  await assert.rejects(
    sql.explain(`SELECT SUM(x) OVER (ORDER BY x RANGE BETWEEN NULL PRECEDING
      AND CURRENT ROW) ${input}`),
    { sqlCode: 'INVALID_ARGUMENT', message: /RANGE offset/ },
  );
  await assert.rejects(
    sql.explain(`SELECT SUM(x) OVER (ORDER BY x RANGE BETWEEN
      make_interval(0, -1) PRECEDING AND CURRENT ROW) ${input}`),
    { sqlCode: 'INVALID_ARGUMENT', message: /RANGE offset/ },
  );
  await assert.rejects(
    sql.explain(`SELECT SUM(x) OVER (ORDER BY x, x RANGE BETWEEN 1 PRECEDING
      AND CURRENT ROW) ${input}`),
    { sqlCode: 'INVALID_ARGUMENT', message: /RANGE offset/ },
  );
  assert.deepEqual(
    (await sql.query(`SELECT SUM(value) OVER (ORDER BY day RANGE BETWEEN
      1 PRECEDING AND CURRENT ROW) FROM VALUES
      (DATE '2024-01-01', 1), (DATE '2024-01-02', 2) AS t(day, value)`)).rows,
    [[1n], [3n]],
  );
  await assert.rejects(
    sql.explain(`SELECT SUM(value) OVER (ORDER BY day RANGE BETWEEN
      1.5 PRECEDING AND CURRENT ROW) FROM VALUES
      (DATE '2024-01-01', 1) AS t(day, value)`),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /Date RANGE offset requires an integer/,
    },
  );
  const invalidWindowCases: readonly (readonly [string, RegExp])[] = [
    ['WINDOW w AS (ORDER BY x), w AS (ORDER BY x)', /Duplicate window/],
    ['WINDOW a AS (b), b AS (a)', /Circular window reference/],
  ];
  for (const [windows, message] of invalidWindowCases) {
    await assert.rejects(
      sql.explain(`SELECT SUM(x) OVER w ${input} ${windows}`),
      { sqlCode: 'INVALID_ARGUMENT', message },
    );
  }
  await assert.rejects(
    sql.explain(`SELECT SUM(x) OVER missing ${input}`),
    { sqlCode: 'INVALID_ARGUMENT', message: /Unknown window/ },
  );
  await assert.rejects(
    sql.explain(`SELECT SUM(x) OVER (w ORDER BY x) ${input}
      WINDOW w AS (ORDER BY x)`),
    { sqlCode: 'INVALID_ARGUMENT', message: /Window clause already defined/ },
  );
  await assert.rejects(
    sql.explain(`SELECT SUM(x) OVER (w PARTITION BY x) ${input}
      WINDOW w AS (PARTITION BY x)`),
    { sqlCode: 'INVALID_ARGUMENT', message: /Window clause already defined/ },
  );
  await assert.rejects(
    sql.explain(`SELECT SUM(x) OVER (w ROWS UNBOUNDED PRECEDING) ${input}
      WINDOW w AS (ROWS UNBOUNDED PRECEDING)`),
    { sqlCode: 'INVALID_ARGUMENT', message: /Window clause already defined/ },
  );
  assert.deepEqual(
    (await sql.query(`SELECT x, SUM(x) OVER derived ${input}
      WINDOW base AS (PARTITION BY x), derived AS (base ORDER BY x)`)).rows,
    [[1, 1n], [2, 2n]],
  );
  await assert.rejects(
    sql.explain(
      'SELECT SUM(ROW_NUMBER() OVER (ORDER BY x)) OVER (ORDER BY x) ' +
        input,
    ),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /Window functions cannot be nested/,
    },
  );
  for (const call of ['LEAD(x)', 'LAG(x)']) {
    await assert.rejects(
      sql.explain(`SELECT ${call} OVER w ${input} WINDOW w AS
        (ORDER BY x ROWS UNBOUNDED PRECEDING)`),
      { sqlCode: 'INVALID_ARGUMENT', message: /does not allow a window frame/ },
    );
  }
  const { rows } = await sql.query(`SELECT
    ROW_NUMBER() OVER (ORDER BY x ROWS UNBOUNDED PRECEDING),
    CUME_DIST() OVER (ORDER BY x RANGE UNBOUNDED PRECEDING)
    ${input} ORDER BY x`);
  assert.deepEqual(rows, [[1, 0.5], [2, 1]]);
});

test('window SUM only overflows when the requested frame overflows', async () => {
  const sql = new SqlSession();
  const maxLong = '9223372036854775807';
  const integerFrames = `FROM VALUES (1, ${maxLong}L), (2, 1L) AS t(id, value)`;
  assert.deepEqual(
    (await sql.query(`SELECT SUM(value) OVER (ORDER BY id ROWS BETWEEN
      CURRENT ROW AND CURRENT ROW) ${integerFrames} ORDER BY id`)).rows,
    [[9223372036854775807n], [1n]],
  );
  await assert.rejects(sql.query(`SELECT SUM(value) OVER (ORDER BY id ROWS
    BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) ${integerFrames}`), {
    sqlCode: 'NUMERIC_OUT_OF_RANGE',
  });

  const maxDecimal = '99999999999999999999999999999999999999';
  const decimalFrames =
    `FROM VALUES (1, CAST('${maxDecimal}' AS DECIMAL(38, 0))), ` +
    '(2, CAST(1 AS DECIMAL(38, 0))) AS t(id, value)';
  assert.deepEqual(
    (await sql.query(`SELECT SUM(value) OVER (ORDER BY id ROWS BETWEEN
      CURRENT ROW AND CURRENT ROW) ${decimalFrames} ORDER BY id`)).rows,
    [[decimal(maxDecimal)], [decimal('1')]],
  );
  await assert.rejects(sql.query(`SELECT SUM(value) OVER (ORDER BY id ROWS
    BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) ${decimalFrames}`), {
    sqlCode: 'NUMERIC_OUT_OF_RANGE',
  });
});

test('navigates across partitions with null treatment and frame values', async () => {
  const sql = new SqlSession();
  const result = await sql.query(`SELECT id,
      LAG(value) IGNORE NULLS OVER (ORDER BY id),
      LEAD(value) IGNORE NULLS OVER (ORDER BY id),
      LEAD(value, 2, -1) OVER (ORDER BY id),
      NTH_VALUE(value, 2) IGNORE NULLS OVER (ORDER BY id
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
    FROM VALUES (1, 10), (2, NULL), (3, 30), (4, NULL), (5, 50) AS t(id, value)
    ORDER BY id`);
  assert.deepEqual(result.rows, [
    [1, null, 30, 30, null],
    [2, 10, 30, null, null],
    [3, 10, 50, 50, 30],
    [4, 30, 50, -1, 30],
    [5, 30, null, -1, 30],
  ]);
});

test('handles zero and negative navigation offsets across a full partition', async () => {
  const sql = new SqlSession();
  const result = await sql.query(`SELECT id,
      LAG(value, 0) OVER (ORDER BY id),
      LEAD(value, -1) OVER (ORDER BY id),
      LAG(value, 1, -1) OVER (ORDER BY id),
      LEAD(value, 1, -1) OVER (ORDER BY id),
      FIRST_VALUE(value) OVER ()
    FROM VALUES (1, 10), (2, 20), (3, 30) AS t(id, value)
    ORDER BY id`);
  assert.deepEqual(result.rows, [
    [1, 10, null, -1, 20, 10],
    [2, 20, 10, 10, 30, 10],
    [3, 30, 20, 20, -1, 10],
  ]);
});

test('evaluates a large multi-key partition cooperatively', async () => {
  const db = new SqlSession().register('window_rows', memorySource(
    [
      { name: 'id', type: 'integer' },
      { name: 'bucket', type: 'integer' },
      { name: 'salt', type: 'integer' },
      { name: 'value', type: 'integer' },
    ],
    Array.from({ length: 1_026 }, (_row, id) => [id, 0, 7, 1]),
  ));
  const result = await db.query(
    'SELECT id, SUM(value) OVER (PARTITION BY bucket, salt ORDER BY id ' +
      'ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running ' +
      'FROM window_rows ORDER BY id',
    { signal: new AbortController().signal },
  );
  assert.equal(result.rows.length, 1_026);
  assert.deepEqual(result.rows[0], [0, 1n]);
  assert.deepEqual(result.rows[1_025], [1_025, 1_026n]);

  const ranked = await db.query(`
    WITH ranked AS (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY id ORDER BY id) AS position
      FROM window_rows
    )
    SELECT id, position FROM ranked WHERE position <= 1 ORDER BY id
  `, { signal: new AbortController().signal });
  assert.equal(ranked.rows.length, 1_026);
  assert.deepEqual(ranked.rows[0], [0, 1]);
  assert.deepEqual(ranked.rows[1_025], [1_025, 1]);

  const unbounded = await db.query(`
    SELECT id, ROW_NUMBER() OVER (PARTITION BY bucket, salt ORDER BY id),
      SUM(value) OVER (PARTITION BY bucket, salt ORDER BY id)
    FROM window_rows ORDER BY id
  `, { signal: new AbortController().signal });
  assert.equal(unbounded.rows.length, 1_026);
  assert.deepEqual(unbounded.rows[0], [0, 1, 1n]);
  assert.deepEqual(unbounded.rows[1_025], [1_025, 1_026, 1_026n]);

  const peers = await db.query(
    'SELECT RANK() OVER (PARTITION BY salt ORDER BY bucket) AS rank ' +
      'FROM window_rows',
    { signal: new AbortController().signal },
  );
  assert.equal(peers.rows.length, 1_026);
  assert.deepEqual(peers.rows[0], [1]);
  assert.deepEqual(peers.rows[1_023], [1]);
});

test('yields cooperatively across bounded ranking and window partitions', async () => {
  const parsed = parseSql(
    'SELECT ROW_NUMBER() OVER (PARTITION BY id ORDER BY id) FROM rows',
  );
  assert.equal(parsed.type, 'select');
  if (parsed.type !== 'select') {
    throw new Error('Expected a SELECT statement');
  }
  const calls = windowCalls(parsed.columns.map(({ expr }) => expr));
  const context: ExpressionContext = {
    columns: [{ name: 'id', type: 'integer' }],
    parameters: [],
  };
  const prepared = prepareWindows(
    calls,
    windowsByName(parsed.windows),
    context,
  );
  assert(prepared.bounded);
  const signal = new AbortController().signal;
  const firstCall = calls[0];
  assert(firstCall);
  const directReader = await operation(
    firstCall, context, true, undefined,
  )([[0]], () => [0, 1], signal);
  assert.equal(await directReader(0, [0, 1], 1), 1);
  const rows = (ids: readonly number[]) => (async function* () {
    for (const id of ids) {
      yield [id];
    }
  })();
  const ids = Array.from({ length: 1_025 }, (_row, index) => index);
  const bounded = await Array.fromAsync(
    prepared.bounded(1, rows(ids), signal),
  );
  assert.equal(bounded.length, ids.length);
  assert.deepEqual(bounded[0], [0, 1]);
  assert.deepEqual(bounded.at(-1), [1_024, 1]);

  const emptyBounded = await Array.fromAsync(
    prepared.bounded(0, rows(ids), signal),
  );
  assert.deepEqual(emptyBounded, []);

  const partitioned = await Array.fromAsync(prepared.execute(
    rows(ids), signal,
  ));
  assert.equal(partitioned.length, ids.length);
  assert.deepEqual(partitioned[0], [0, 1]);
  assert.deepEqual(partitioned.at(-1), [1_024, 1]);

  const singlePartition = await Array.fromAsync(prepared.execute(
    rows(Array.from({ length: 1_022 }, () => 1)), signal,
  ));
  assert.equal(singlePartition.length, 1_022);
  assert.deepEqual(singlePartition[0], [1, 1]);
  assert.deepEqual(singlePartition.at(-1), [1, 1_022]);
});

test('yields across many distinct window specifications', async () => {
  const width = 1_024;
  const projections = Array.from(
    { length: width },
    (_value, index) => `ROW_NUMBER() OVER (ORDER BY c${index})`,
  );
  const parsed = parseSql(`SELECT ${projections.join(', ')} FROM rows`);
  assert.equal(parsed.type, 'select');
  if (parsed.type !== 'select') {
    throw new Error('Expected a SELECT statement');
  }
  const context: ExpressionContext = {
    columns: Array.from({ length: width }, (_value, index) => ({
      name: `c${index}`,
      type: 'integer',
    })),
    parameters: [],
  };
  const calls = windowCalls(parsed.columns.map(({ expr }) => expr));
  assert.equal(calls.length, width);
  const prepared = prepareWindows(
    calls, windowsByName(parsed.windows), context,
  );
  async function* rows() {
    yield Array.from({ length: width }, (_value, index) => index);
  }
  const output = await Array.fromAsync(
    prepared.execute(rows(), new AbortController().signal),
  );
  assert.equal(output.length, 1);
  assert.deepEqual(output[0], [
    ...Array.from({ length: width }, (_value, index) => index),
    ...Array.from({ length: width }, () => 1),
  ]);
});

test('prepares bounded aggregate frames cooperatively', async () => {
  const db = new SqlSession().register(
    'bounded_window_rows',
    memorySource(
      [
        { name: 'id', type: 'integer' },
        { name: 'value', type: 'integer' },
      ],
      Array.from({ length: 1_025 }, (_row, id) => [id, 1]),
    ),
  );
  const result = await db.query(
    'SELECT id, SUM(value) OVER (ORDER BY id ' +
      'ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING) AS adjacent ' +
      'FROM bounded_window_rows ORDER BY id',
    { signal: new AbortController().signal },
  );

  assert.equal(result.rows.length, 1_025);
  assert.deepEqual(result.rows[0], [0, 2n]);
  assert.deepEqual(result.rows[1], [1, 3n]);
  assert.deepEqual(result.rows[1_024], [1_024, 2n]);

  const partitionValues = await db.query(
    'SELECT id, LAG(value, 0) IGNORE NULLS OVER (ORDER BY id), ' +
      'FIRST_VALUE(value) OVER (ORDER BY id ROWS BETWEEN ' +
      'UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING), ' +
      'COUNT(*) OVER (ORDER BY id ROWS BETWEEN 3 PRECEDING AND CURRENT ROW), ' +
      'DENSE_RANK() OVER (ORDER BY id) FROM bounded_window_rows ORDER BY id',
    { signal: new AbortController().signal },
  );
  assert.equal(partitionValues.rows.length, 1_025);
  assert.deepEqual(partitionValues.rows[0], [0, 1, 1, 1n, 1]);
  assert.deepEqual(partitionValues.rows[1_024], [1_024, 1, 1, 4n, 1_025]);

  const aggregateSubquery = await db.query(
    'SELECT SUM(value + (SELECT 1)) OVER (ORDER BY id ' +
      'ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING) ' +
      'FROM bounded_window_rows WHERE id < 2 ORDER BY id',
    { signal: new AbortController().signal },
  );
  assert.deepEqual(aggregateSubquery.rows, [[4n], [4n]]);

  const filteredCount = await db.query(
    'SELECT COUNT(*) FILTER (WHERE id > (SELECT 100)) OVER (ORDER BY id ' +
      'ROWS BETWEEN 3 PRECEDING AND CURRENT ROW) ' +
      'FROM bounded_window_rows WHERE id < 2 ORDER BY id',
    { signal: new AbortController().signal },
  );
  assert.deepEqual(filteredCount.rows, [[0n], [0n]]);
});

test('returns the empty value for empty prefix range frames', async () => {
  const parsed = parseSql('SELECT COUNT(*)');
  assert.equal(parsed.type, 'select');
  if (parsed.type !== 'select') {
    throw new Error('Expected a SELECT statement');
  }
  const call = parsed.columns[0]?.expr;
  assert.equal(call?.type, 'call');
  if (call?.type !== 'call') {
    throw new Error('Expected COUNT(*)');
  }
  const prepare = prepareFrameAggregate(
    call,
    { columns: [], parameters: [] },
    true,
    true,
  );
  const evaluate = await prepare([[1], [2]]);
  assert.equal(await evaluate(0, 0), 0n);
  assert.equal(await evaluate(0, 1), 1n);
  assert.equal(await evaluate(1, 2), 1n);
});

test('prepares subquery filters in aggregate frames', async () => {
  const parsed = parseSql('SELECT COUNT(*)');
  assert.equal(parsed.type, 'select');
  if (parsed.type !== 'select') {
    throw new Error('Expected a SELECT statement');
  }
  const call = parsed.columns[0]?.expr;
  assert.equal(call?.type, 'call');
  if (call?.type !== 'call') {
    throw new Error('Expected COUNT(*)');
  }
  const filter: Expr = { type: 'boolean', value: true };
  call.filter = filter;
  const subquery: SubqueryExpression = {
    type: 'boolean',
    outerExpressions: [],
    compile: () => () => true,
    async prepare() {
      return true;
    },
  };
  const prepare = prepareFrameAggregate(
    call,
    {
      columns: [],
      parameters: [],
      subqueries: new Map([[filter, subquery]]),
    },
    true,
  );
  const evaluate = await prepare([[1], [2]]);
  assert.equal(await evaluate(0, 2), 2n);
});

test('covers single-row ranks, oversized tiles, and invalid non-aggregate clauses', async () => {
  const sql = new SqlSession();
  assert.deepEqual(
    (await sql.query(`SELECT PERCENT_RANK() OVER (ORDER BY x),
      CUME_DIST() OVER (ORDER BY x), NTILE(4) OVER (ORDER BY x)
      FROM VALUES (1) AS t(x)`)).rows,
    [[0, 1, 1]],
  );
  assert.deepEqual(
    (await sql.query(`SELECT NTILE(8) OVER (ORDER BY x)
      FROM VALUES (1), (2), (3) AS t(x)`)).rows,
    [[1], [2], [3]],
  );
  await assert.rejects(
    sql.explain(
      'SELECT ROW_NUMBER() IGNORE NULLS OVER (ORDER BY x) ' +
        'FROM VALUES (1) AS t(x)',
    ),
    { sqlCode: 'INVALID_ARGUMENT', message: /does not take IGNORE NULLS/ },
  );
  await assert.rejects(
    sql.explain(
      'SELECT ROW_NUMBER() FILTER (WHERE x > 0) OVER (ORDER BY x) ' +
        'FROM VALUES (1) AS t(x)',
    ),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /FILTER and DISTINCT require an aggregate/,
    },
  );
  await assert.rejects(
    sql.explain(
      'SELECT unsupported_window(x) OVER (ORDER BY x) ' +
        'FROM VALUES (1) AS t(x)',
    ),
    { sqlCode: 'UNSUPPORTED_FEATURE', message: /Unsupported window function/ },
  );
  await assert.rejects(
    sql.explain(
      'SELECT NTH_VALUE(x, 0) OVER (ORDER BY x) FROM VALUES (1) AS t(x)',
    ),
    { sqlCode: 'INVALID_ARGUMENT', message: /integer >= 1/ },
  );
  for (const call of [
    'ROW_NUMBER(1)',
    'LEAD(x, 1, 2, 3)',
    'NTH_VALUE(x)',
  ]) {
    await assert.rejects(
      sql.explain(
        `SELECT ${call} OVER (ORDER BY x) FROM VALUES (1) AS t(x)`,
      ),
      { sqlCode: 'INVALID_ARGUMENT', message: /Invalid arguments/ },
    );
  }
  assert.deepEqual(
    (await sql.query(`SELECT NTH_VALUE(x, 1) OVER (ORDER BY x ROWS BETWEEN
      1 FOLLOWING AND 1 FOLLOWING) FROM VALUES (1), (2) AS t(x) ORDER BY x`))
      .rows,
    [[2], [null]],
  );
});

test('computes multi-row percent ranks and navigation over computed references', async () => {
  const sql = new SqlSession();
  assert.deepEqual(
    (await sql.query(`SELECT PERCENT_RANK() OVER (ORDER BY x)
      FROM VALUES (1), (2), (3) AS t(x)`)).rows,
    [[0], [0.5], [1]],
  );

  const parsed = parseSql('SELECT LEAD(id) OVER (ORDER BY id) FROM rows');
  assert.equal(parsed.type, 'select');
  if (parsed.type !== 'select') {
    throw new Error('Expected a SELECT statement');
  }
  const call = windowCalls(parsed.columns.map(({ expr }) => expr))[0];
  assert(call);
  const operand = call.args[0];
  assert(operand);
  const context: ExpressionContext = {
    columns: [{ name: 'id', type: 'integer' }],
    parameters: [],
    computed: new Map<Expr, Evaluate>([
      [operand, (row: SqlRow) => Number(row[0]) + 10],
    ]),
  };
  const rows: SqlRow[] = [[1], [2], [3]];
  const reader = await operation(call, context, true, undefined)(
    rows,
    () => [0, rows.length],
  );
  assert.equal(await reader(0, [0, rows.length], 1), 12);
});

test('counts bounded rows and range peers including empty and nullable frames', async () => {
  const sql = new SqlSession();
  const result = await sql.query(`
    SELECT id,
      count(v) OVER (ORDER BY id ROWS BETWEEN 1 FOLLOWING AND 2 FOLLOWING),
      count(*) OVER (ORDER BY k RANGE BETWEEN CURRENT ROW AND 1 FOLLOWING),
      count(v) FILTER (WHERE id > 1) OVER
        (ORDER BY id ROWS BETWEEN 2 PRECEDING AND 1 PRECEDING)
    FROM VALUES (1, 1, 5), (2, 1, NULL), (3, 2, 6), (4, 5, 7) AS t(id, k, v)
    ORDER BY id
  `);
  assert.deepEqual(result.rows, [
    [1, 1n, 3n, 0n], [2, 2n, 3n, 0n], [3, 1n, 1n, 0n], [4, 0n, 1n, 1n],
  ]);
});

test('ranking-only windows preserve peer boundaries and partition sizes', async () => {
  const db = new SqlSession();
  const result = await db.query(
    'SELECT id, ROW_NUMBER() OVER w, RANK() OVER w, DENSE_RANK() OVER w, ' +
    'PERCENT_RANK() OVER w, CUME_DIST() OVER w, NTILE(2) OVER w ' +
    'FROM VALUES (1, 1, 3), (2, 2, 1), (3, 1, 1), (4, 1, 1) AS t(id, g, v) ' +
    'WINDOW w AS (PARTITION BY g ORDER BY v) ORDER BY id',
  );
  assert.deepEqual(result.rows, [
    [1, 3, 3, 2, 1, 1, 2], [2, 1, 1, 1, 0, 1, 1],
    [3, 1, 1, 1, 0, 2 / 3, 1], [4, 2, 1, 1, 0, 2 / 3, 1],
  ]);
});
