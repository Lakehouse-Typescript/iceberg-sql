import assert from 'node:assert/strict';
import { test } from 'node:test';
import { date, SqlSession, timestamp } from '../../../src/index.ts';

test('months_between uses the UTC calendar day and whole seconds', async () => {
  const sql = new SqlSession();
  const { rows } = await sql.query(`
    SELECT months_between(stamp, base),
           months_between(base, stamp, false)
    FROM VALUES
      (1, '2024-03-01 00:30:00+02:00', '2024-01-31'),
      (2, '2024-12-31 23:45:00-02:00', '2024-12-01'),
      (3, '2024-01-02 00:00:00.999999', '2024-01-01'),
      (4, NULL, '2024-01-01')
    AS t(id, stamp, base)
    ORDER BY id
  `);
  assert.deepEqual(rows, [
    [1, -1], [1, -1], [0.03225806, -1 / 31], [null, null],
  ]);
  const mixed = await sql.query(`
    SELECT months_between('2024-03-01 00:30:00+02:00', DATE '2024-01-31'),
           months_between(TIMESTAMP '1969-12-31 22:59:59.9',
                          TIMESTAMP '1969-12-30 23:00:00.1', false)
  `);
  assert.deepEqual(mixed.rows, [[1, 86_399 / (31 * 86_400)]]);
});

test('UTC offset formats round-trip through to_timestamp', async () => {
  const sql = new SqlSession();
  const formats = 'X XX XXX XXXX XXXXX x xx xxx xxxx xxxxx Z ZZ ZZZ ZZZZ ZZZZZ';
  const output = await sql.query(`
    SELECT date_format('2024-03-01 00:30:00+02:00', '${formats}')
  `);
  assert.deepEqual(output.rows, [[
    'Z Z Z Z Z +00 +0000 +00:00 +0000 +00:00 +0000 +0000 +0000 GMT Z',
  ]]);
  for (const offset of formats.split(' ')) {
    const pattern = 'yyyy-MM-dd HH:mm:ss' + offset;
    const { rows } = await sql.query(`
      SELECT to_timestamp(date_format('2024-03-01 00:30:00+02:00', $1), $1)
    `, { parameters: [pattern] });
    assert.deepEqual(rows, [[timestamp('2024-02-29T22:30:00')]], offset);
  }
  await assert.rejects(
    sql.query("SELECT date_format(DATE '2024-02-29', 'XXXXXX')"),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
});

test('date patterns honor UTC offsets, text case and escaped quotes', async () => {
  const sql = new SqlSession();
  const { rows } = await sql.query(`
    SELECT to_date('2024-03-01 00:30:00+02:00', 'yyyy-MM-dd HH:mm:ssXXX'),
           to_timestamp('2024-03-01 00:00GMT+02:30', 'yyyy-MM-dd HH:mmZZZZ'),
           to_timestamp('29 FEBRUARY 2024', 'dd MMMM yyyy'),
           to_date('29 feb 2024', 'dd MMM yyyy'),
           date_format(DATE '2024-02-29', "yyyy''MM''dd"),
           to_date("2024'02'29", "yyyy''MM''dd"),
           to_timestamp('2024-02-29t23:59z', "yyyy-MM-dd'T'HH:mmX")
  `);
  const leap = date('2024-02-29');
  assert.deepEqual(rows, [[
    leap, timestamp('2024-02-29T21:30:00'), timestamp('2024-02-29T00:00:00'),
    leap, "2024'02'29", leap, timestamp('2024-02-29T23:59:00'),
  ]]);
});

test('day of year respects minimum width and agrees with calendar fields', async () => {
  const sql = new SqlSession();
  const { rows } = await sql.query(`
    SELECT to_date('2024-366', 'yyyy-D'), to_date('2024-366', 'yyyy-DD'),
           to_timestamp('2024-360 12:34', 'yyyy-D HH:mm'),
           to_date('2024-02-29 060', 'yyyy-MM-dd DDD')
  `);
  const yearEnd = date('2024-12-31');
  assert.deepEqual(rows, [[
    yearEnd, yearEnd, timestamp('2024-12-25T12:34:00'), date('2024-02-29'),
  ]]);
  for (const parameters of [
    ['2024-1', 'yyyy-DD'], ['2023-366', 'yyyy-D'],
    ['2024-03-02 060', 'yyyy-MM-dd DDD'],
    ['2024-03 060', 'yyyy-MM DDD'], ['2024-02 060', 'yyyy-dd DDD'],
  ]) {
    await assert.rejects(
      sql.query('SELECT to_timestamp($1, $2)', { parameters }),
      { sqlCode: 'INVALID_ARGUMENT' },
    );
  }
});

test('next_day matches complete Spark weekday names and abbreviations', async () => {
  const sql = new SqlSession();
  const { rows } = await sql.query(`
    SELECT next_day(DATE '2024-02-29', 'Mo'),
           next_day(DATE '2024-02-29', 'mon'),
           next_day(DATE '2024-02-29', 'MONDAY'),
           next_day(DATE '2024-02-29', NULL)
  `);
  const monday = date('2024-03-04');
  assert.deepEqual(rows, [[monday, monday, monday, null]]);
  for (const weekday of ['monsoon', 'tues', ' Wednesday ', '']) {
    await assert.rejects(
      sql.query("SELECT next_day(DATE '2024-02-29', $1)", {
        parameters: [weekday],
      }),
      { sqlCode: 'INVALID_ARGUMENT' },
    );
  }
});

test('date conversion patterns only reinterpret text inputs', async () => {
  const { rows } = await new SqlSession().query(`
    SELECT to_date(DATE '2024-05-11', 'yyyy-dd-MM'),
           to_date('2024-05-11', 'yyyy-dd-MM'),
           to_timestamp(DATE '2024-05-11', NULL),
           to_date(TIMESTAMP '2024-05-11 12:34:56', NULL),
           to_timestamp(TIMESTAMP '2024-05-11 12:34:56.123456', 'yyyy-dd-MM'),
           to_date('2024-05-11', NULL),
           to_timestamp(NULL, 'yyyy-dd-MM')
  `);
  assert.deepEqual(rows, [[
    date('2024-05-11'), date('2024-11-05'), timestamp('2024-05-11T00:00:00'),
    date('2024-05-11'), timestamp('2024-05-11T12:34:56.123456'), null, null,
  ]]);
});

test('date_trunc uses UTC for named zones, including overlaps and gaps', async () => {
  const { rows } = await new SqlSession().query(`
    SELECT date_trunc('day', '2024-03-01 00:30:00 Asia/Tokyo'),
           date_trunc('hour', '2024-11-03 01:30:00 America/New_York'),
           date_trunc('hour', '2024-03-10 02:30:00 America/New_York')
  `);
  assert.deepEqual(rows, [[
    timestamp('2024-02-29T00:00:00'), timestamp('2024-11-03T05:00:00'),
    timestamp('2024-03-10T07:00:00'),
  ]]);
});

test('compact numeric dates use fixed widths to separate adjacent fields', async () => {
  const sql = new SqlSession();
  const { rows } = await sql.query(`
    SELECT to_date('2024-112', 'yyyy-Mdd'), to_date('2024-112', 'yyyy-MMd'),
           to_date('2024366', 'yyyyDDD'),
           to_date('002024-02-29', 'yyyyyy-MM-dd'),
           to_timestamp('20240229123456', 'yyyyMMddHHmmss')
  `);
  assert.deepEqual(rows, [[
    date('2024-01-12'), date('2024-11-02'), date('2024-12-31'),
    date('2024-02-29'), timestamp('2024-02-29T12:34:56'),
  ]]);
  for (const parameters of [
    ['2024-112', 'yyyy-Md'], ['2024366', 'yyyyD'],
    ['2024-01-002', 'yyyy-MM-ddd'], ['2024-0001', 'yyyy-DDDD'],
  ]) {
    await assert.rejects(
      sql.query('SELECT to_date($1, $2)', { parameters }),
      { sqlCode: 'INVALID_ARGUMENT' },
    );
  }
});

test('reports group equivalent offsets on the same UTC day', async () => {
  const { rows } = await new SqlSession().query(`
    SELECT date_format(stamp, 'yyyy-MM-dd') AS d, hour(stamp) AS h,
           sum(cents) AS total
    FROM VALUES ('2024-03-01 00:30:00+02:00', 100),
                ('2024-02-29 22:30:00Z', 200)
    AS orders(stamp, cents)
    GROUP BY date_format(stamp, 'yyyy-MM-dd'), hour(stamp)
    ORDER BY d, h
  `);
  assert.deepEqual(rows, [['2024-02-29', 22, 300n]]);
});

test('compact offsets apply to instants and preserve explicit wall time',
  async () => {
    const { rows } = await new SqlSession().query(`
      SELECT to_timestamp('2024-01-01 00:00:00+01'),
             TIMESTAMP '2024-01-01 00:00:00+0130',
             TIMESTAMP '2024-01-01 00:00:00-07',
             CAST('2024-01-01 00:00:00+0130' AS TIMESTAMP_LTZ),
             CAST('2024-01-01 00:00:00+0130' AS TIMESTAMP_NTZ),
             TIMESTAMP '2024-01-01'
    `);
    assert.deepEqual(rows, [[
      timestamp('2023-12-31T23:00:00'),
      timestamp('2024-01-01T00:00:00+01:30'),
      timestamp('2024-01-01T00:00:00-07:00'),
      timestamp('2024-01-01T00:00:00+01:30'),
      timestamp('2024-01-01T00:00:00'),
      timestamp('2024-01-01T00:00:00'),
    ]]);
  });

test('timestamp literals honor named zones unless explicitly NTZ', async () => {
  const { rows } = await new SqlSession().query(`
    SELECT TIMESTAMP '2024-03-01 00:30:00 UTC+02:00',
           TIMESTAMP '2024-03-01 00:30:00 GMT-0400',
           TIMESTAMP '2024-03-01 00:30:00 Europe/Berlin',
           TIMESTAMP_NTZ '2024-03-01 00:30:00 Europe/Berlin'
  `);
  assert.deepEqual(rows, [[
    timestamp('2024-03-01T00:30:00+02:00'),
    timestamp('2024-03-01T00:30:00-04:00'),
    timestamp('2024-03-01T00:30:00+01:00'),
    timestamp('2024-03-01T00:30:00'),
  ]]);
});
