import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  date,
  decimal,
  formatInterval,
  interval,
  memorySource,
  SqlSession,
  SqlSyntaxError,
  timestamp,
} from '../../../src/index.ts';
import {
  commonIntervalType,
  convertInterval,
  intervalField,
  intervalText,
  intervalType,
  makeCalendarInterval,
  multiUnitInterval,
  qualifiedInterval,
} from '../../../src/values/interval.ts';
import type { SqlIntervalType } from '../../../src/values/interval.ts';

test('round-trips the ANSI interval qualifiers and Spark multi-unit literals', async () => {
  const sql = new SqlSession();
  const cases: [text: string, type: SqlIntervalType, value: bigint][] = [
    ['2', 'interval year', 24n],
    ['2-3', 'interval year to month', 27n],
    ['03', 'interval month', 3n],
    ['2', 'interval day', 172800000000n],
    ['2 05', 'interval day to hour', 190800000000n],
    ['2 05:06', 'interval day to minute', 191160000000n],
    ['2 05:06:07.123456', 'interval day to second', 191167123456n],
    ['05', 'interval hour', 18000000000n],
    ['05:06', 'interval hour to minute', 18360000000n],
    ['05:06:07', 'interval hour to second', 18367000000n],
    ['06', 'interval minute', 360000000n],
    ['06:07.123', 'interval minute to second', 367123000n],
    ['07.123456', 'interval second', 7123456n],
  ];
  for (const [text, type, expected] of cases) {
    const literal = `INTERVAL '${text}' ${type.slice(9).toUpperCase()}`;
    const value = interval(expected, type);
    const result = await sql.query(
      `SELECT ${literal}, CAST($1 AS ${type})`,
      {
        parameters: [formatInterval(value)],
      },
    );
    assert.deepEqual(
      result.columns.map(({ type }) => type),
      [type, type],
    );
    assert.deepEqual(result.rows, [[value, value]]);
  }
  assert.deepEqual(
    (
      await sql.query(
        "SELECT INTERVAL 2 WEEKS, INTERVAL '1 day 2 hours',\n" +
          "    INTERVAL 1 YEAR 2 MONTHS, INTERVAL -'-2-03' YEAR TO " +
          "MONTH, INTERVAL '3.123456789' SECOND",
      )
    ).rows,
    [
      [
        interval(1209600000000n, 'interval day'),
        interval(93600000000n, 'interval day to hour'),
        interval(14n, 'interval year to month'),
        interval(27n, 'interval year to month'),
        interval(3123456n, 'interval second'),
      ],
    ],
  );
  assert.deepEqual(
    (await sql.query('SELECT interval + 1 FROM (VALUES (7)) t(interval)'))
      .rows,
    [[8]],
  );
});

test('preserves date and timestamp types, month-end rules and nanoseconds', async () => {
  const sql = new SqlSession();
  const result = await sql.query(
    "SELECT DATE '2024-01-31' + INTERVAL 1 MONTH,\n" +
      "    DATE '2023-03-31' - INTERVAL 1 MONTH, INTERVAL 1 DAY " +
      "+ DATE '2024-02-28',\n" +
      "    DATE '2024-02-28' + INTERVAL 24 HOURS, DATE " +
      "'2024-02-29' - DATE '2024-02-27',\n" +
      "    TIMESTAMP_NTZ '1969-12-31 23:59:59.999999999' + " +
      'INTERVAL 1 MICROSECOND,\n' +
      "    TIMESTAMPTZ '2024-01-31T01:02:03.000000123Z' + " +
      'INTERVAL 1 MONTH,\n' +
      "    TIMESTAMP_NTZ '2024-01-01 01:00:00' - DATE " +
      "'2024-01-01',\n" +
      "    DATE '2024-02-28' + CAST(NULL AS INTERVAL HOUR)",
  );
  assert.deepEqual(
    result.columns.map(({ type }) => type),
    [
      'date',
      'date',
      'date',
      'timestamp',
      'interval day',
      'timestamp',
      'timestamptz',
      'interval day to second',
      'timestamp',
    ],
  );
  assert.deepEqual(result.rows, [
    [
      date('2024-02-29'),
      date('2023-02-28'),
      date('2024-02-29'),
      timestamp('2024-02-29T00:00:00'),
      interval(172800000000n, 'interval day'),
      timestamp(999n),
      timestamp('2024-02-29T01:02:03.000000123Z'),
      interval(3600000000n, 'interval day to second'),
      null,
    ],
  ]);
  assert.equal(result.columns[5]?.icebergType, 'timestamp_ns');
  assert.equal(result.columns[6]?.icebergType, 'timestamptz_ns');
});

test('parses timestamp literals after their complete type spelling', async () => {
  const result = await new SqlSession().query(`
    SELECT
      TIMESTAMP '2024-01-01 00:00:00',
      TIMESTAMP '2024-01-01T00:00:00Z',
      TIMESTAMP WITH TIME ZONE '2024-01-01T00:00:00Z',
      TIMESTAMP WITHOUT TIME ZONE '2024-01-01 00:00:00',
      TIMESTAMPTZ '2024-01-01T00:00:00Z',
      TIMESTAMP_NTZ '2024-01-01 00:00:00',
      TIMESTAMP_LTZ '2024-01-01T00:00:00Z'
  `);
  assert.deepEqual(
    result.columns.map(({ type }) => type),
    [
      'timestamp', 'timestamptz', 'timestamptz', 'timestamp',
      'timestamptz', 'timestamp', 'timestamptz',
    ],
  );
  assert.deepEqual(result.rows, [[
    timestamp('2024-01-01T00:00:00'),
    timestamp('2024-01-01T00:00:00Z'),
    timestamp('2024-01-01T00:00:00Z'),
    timestamp('2024-01-01T00:00:00'),
    timestamp('2024-01-01T00:00:00Z'),
    timestamp('2024-01-01T00:00:00'),
    timestamp('2024-01-01T00:00:00Z'),
  ]]);

  const namedColumn = new SqlSession().register(
    'source',
    memorySource([{ name: 'timestamp', type: 'string' }], [['column value']]),
  );
  assert.deepEqual(
    (await namedColumn.query('SELECT timestamp FROM source')).rows,
    [['column value']],
  );
});

test('compares, scales, aggregates and extracts exact intervals', async () => {
  const sql = new SqlSession();
  assert.deepEqual(
    (
      await sql.query(
        'SELECT INTERVAL 24 HOURS = INTERVAL 1 DAY,\n' +
          "    INTERVAL '1-02' YEAR TO MONTH IN (INTERVAL 2 MONTHS, " +
          'INTERVAL 14 MONTHS),\n' +
          '    CAST(INTERVAL -1 MONTH * 1.5 AS STRING), ' +
          'CAST(INTERVAL -1 MICROSECOND / 2 AS STRING),\n' +
          '    CAST(ABS(INTERVAL -2 DAYS) AS STRING), EXTRACT(MONTH ' +
          "FROM INTERVAL '-2-03' YEAR TO MONTH),\n" +
          "    EXTRACT(SECOND FROM INTERVAL '-2 05:06:07.123456' DAY " +
          'TO SECOND)',
      )
    ).rows,
    [
      [
        true,
        true,
        "INTERVAL '-0-2' YEAR TO MONTH",
        "INTERVAL '-0 00:00:00.000001' DAY TO SECOND",
        "INTERVAL '2' DAY",
        -3,
        decimal('-7.123456'),
      ],
    ],
  );
  assert.deepEqual(
    (
      await sql.query(
        'SELECT SUM(a), AVG(a), MIN(a) FROM (VALUES (INTERVAL 1 ' +
          'DAY), (INTERVAL 2 DAYS), (NULL)) t(a)',
      )
    ).rows,
    [
      [
        interval(259200000000n, 'interval day'),
        interval(129600000000n, 'interval day to second'),
        interval(86400000000n, 'interval day'),
      ],
    ],
  );
  const deduped = await sql.query(
    'WITH periods(i) AS (SELECT INTERVAL 1 DAY UNION SELECT ' +
      'INTERVAL 24 HOURS)\n' +
      "    SELECT i, DATE '2024-01-01' + i FROM periods",
  );
  assert.deepEqual(deduped.rows, [
    [
      interval(86400000000n, 'interval day to hour'),
      timestamp('2024-01-02T00:00:00'),
    ],
  ]);
  assert.deepEqual(
    deduped.columns.map(({ type }) => type),
    ['interval day to hour', 'timestamp'],
  );
});

test('casts interval quantities in their trailing unit with Spark rounding', async () => {
  const sql = new SqlSession();
  const result = await sql.query(
    'SELECT CAST(2 AS INTERVAL DAY TO HOUR), CAST(2.5 AS ' +
      'INTERVAL SECOND),\n' +
      "    CAST(INTERVAL .5 SECOND AS STRING), CAST(INTERVAL '1 " +
      "03:04:05.678912' DAY TO SECOND AS BIGINT),\n" +
      "    CAST(INTERVAL '1 03:04:05.678912' DAY TO SECOND AS " +
      "DECIMAL(20,7)), CAST(INTERVAL '-1.7' SECOND AS INT),\n" +
      '    CAST(CAST(1.5 AS INTERVAL YEAR) AS INTERVAL YEAR TO ' +
      'MONTH),\n' +
      "    DATE '2024-01-02' + CAST(-1.5 AS INTERVAL DAY), " +
      'CAST(-.0000005 AS INTERVAL SECOND)',
  );
  assert.deepEqual(result.rows, [
    [
      interval(7200000000n, 'interval day to hour'),
      interval(2500000n, 'interval second'),
      "INTERVAL '00.5' SECOND",
      97445n,
      decimal('97445.6789120'),
      -1,
      interval(18n, 'interval year to month'),
      date('2024-01-01'),
      interval(-1n, 'interval second'),
    ],
  ]);
  await assert.rejects(
    sql.query('SELECT CAST(CAST(1 AS DOUBLE) AS INTERVAL DAY)'),
    /Cannot cast double/,
  );
});

test('coerces mixed interval qualifiers consistently in comparisons, joins and subqueries', async () => {
  const sql = new SqlSession();
  const result = await sql.query(
    'WITH a(i) AS (VALUES (CAST(1.0001 AS INTERVAL DAY))),\n' +
      '    b(i) AS (VALUES (INTERVAL 24 HOUR))\n' +
      '    SELECT a.i = INTERVAL 24 HOUR, a.i = INTERVAL 1 DAY, ' +
      'a.i IN (INTERVAL 24 HOUR),\n' +
      '      a.i IN (INTERVAL 24 HOUR, INTERVAL 0 SECOND), a.i ' +
      'IN (SELECT i FROM b),\n' +
      '      EXISTS(SELECT 1 FROM b WHERE b.i = a.i), (SELECT ' +
      'COUNT(*) FROM b WHERE b.i = a.i),\n' +
      '      CAST(a.i + INTERVAL 1 HOUR AS INTERVAL DAY TO ' +
      'SECOND)\n' +
      '    FROM a JOIN b ON a.i = b.i',
  );
  assert.deepEqual(result.rows, [
    [
      true,
      false,
      true,
      false,
      true,
      true,
      1n,
      interval(90000000000n, 'interval day to second'),
    ],
  ]);
  assert.deepEqual(
    (
      await sql.query(
        'SELECT i FROM (VALUES (CAST(1.0001 AS INTERVAL DAY))) ' +
          'a(i)\n' +
          '    FULL JOIN (VALUES (INTERVAL 24 HOUR)) b(i) USING (i)',
      )
    ).rows,
    [[interval(86400000000n, 'interval day to hour')]],
  );
});

test('applies calendar and duration intervals to ascending and descending temporal RANGE windows', async () => {
  const sql = new SqlSession();
  const months = await sql.query(
    'SELECT d, count(*) OVER (ORDER BY d RANGE BETWEEN ' +
      'INTERVAL 1 MONTH PRECEDING AND CURRENT ROW)\n' +
      "    FROM (VALUES (DATE '2024-01-31'), (DATE " +
      "'2024-02-28'), (DATE '2024-02-29'), (DATE '2024-03-31')) " +
      't(d) ORDER BY d',
  );
  assert.deepEqual(months.rows, [
    [date('2024-01-31'), 1n],
    [date('2024-02-28'), 2n],
    [date('2024-02-29'), 3n],
    [date('2024-03-31'), 2n],
  ]);
  const calendarMonths = await sql.query(
    'SELECT d, count(*) OVER (ORDER BY d RANGE BETWEEN ' +
      'make_interval(0, 1) PRECEDING AND CURRENT ROW)\n' +
      "    FROM (VALUES (DATE '2024-01-31'), (DATE " +
      "'2024-02-28'), (DATE '2024-02-29'), (DATE '2024-03-31')) " +
      't(d) ORDER BY d',
  );
  assert.deepEqual(calendarMonths.rows, [
    [date('2024-01-31'), 1n],
    [date('2024-02-28'), 2n],
    [date('2024-02-29'), 3n],
    [date('2024-03-31'), 2n],
  ]);
  const hours = await sql.query(
    'SELECT id, count(*) OVER (ORDER BY t DESC RANGE BETWEEN ' +
      'INTERVAL 2 HOURS PRECEDING AND CURRENT ROW)\n' +
      "    FROM (VALUES (1, TIMESTAMP '2024-01-01 00:00:00'), " +
      "(2, TIMESTAMP '2024-01-01 01:00:00'),\n" +
      "      (3, TIMESTAMP '2024-01-01 03:00:00'), (4, NULL)) " +
      't(id, t) ORDER BY id',
  );
  assert.deepEqual(hours.rows, [
    [1, 2n],
    [2, 2n],
    [3, 1n],
    [4, 1n],
  ]);

  const days = await sql.query(
    'SELECT d, count(*) OVER (ORDER BY d RANGE BETWEEN ' +
      'make_interval(0, 0, 0, 1) PRECEDING AND CURRENT ROW)\n' +
      "    FROM (VALUES (DATE '2024-01-01'), (DATE '2024-01-02')) t(d) " +
      'ORDER BY d',
  );
  assert.deepEqual(days.rows, [
    [date('2024-01-01'), 1n],
    [date('2024-01-02'), 2n],
  ]);

  const microseconds = await sql.query(
    'SELECT t, count(*) OVER (ORDER BY t RANGE BETWEEN ' +
      'make_interval(0, 0, 0, 0, 0, 0, 0.000001) PRECEDING ' +
      'AND CURRENT ROW)\n' +
      "    FROM (VALUES (TIMESTAMP '2024-01-01 00:00:00'), " +
      "(TIMESTAMP '2024-01-01 00:00:00.000001')) t(t) ORDER BY t",
  );
  assert.deepEqual(microseconds.rows, [
    [timestamp('2024-01-01 00:00:00'), 1n],
    [timestamp('2024-01-01 00:00:00.000001'), 2n],
  ]);

  const zeroOffsets = await sql.query(
    'SELECT t,\n' +
      '  count(*) OVER (ORDER BY t RANGE BETWEEN make_interval() ' +
      'PRECEDING AND CURRENT ROW),\n' +
      '  count(*) OVER (ORDER BY t RANGE BETWEEN INTERVAL 0 SECOND ' +
      'PRECEDING AND CURRENT ROW)\n' +
      "FROM (VALUES (TIMESTAMP '2024-01-01 00:00:00'), " +
      "(TIMESTAMP '2024-01-01 00:00:00')) t(t)",
  );
  assert.deepEqual(zeroOffsets.rows, [
    [timestamp('2024-01-01 00:00:00'), 2n, 2n],
    [timestamp('2024-01-01 00:00:00'), 2n, 2n],
  ]);
});

test('reports invalid interval literals, type combinations and overflow', async () => {
  const sql = new SqlSession();
  for (const text of [
    'INTERVAL 1 MONTH 2 DAYS',
    "INTERVAL '2-12' YEAR TO MONTH",
    "INTERVAL '3:12' DAY TO HOUR",
    "INTERVAL '1:60' MINUTE TO SECOND",
    "INTERVAL '2' DAY TO DAY",
    'INTERVAL 2147483648 MONTHS',
    "INTERVAL '9223372036854.775808' SECOND",
  ]) {
    await assert.rejects(sql.query(`SELECT ${text}`), SqlSyntaxError, text);
  }
  await assert.rejects(
    sql.query('SELECT INTERVAL 1 DAY + INTERVAL 1 MONTH'),
    /Cannot combine SQL types/,
  );
  await assert.rejects(
    sql.query('SELECT INTERVAL 1 DAY / 0'),
    /Division by zero/,
  );
  await assert.rejects(
    sql.query('SELECT INTERVAL 2147483647 MONTH + INTERVAL 1 MONTH'),
    /Interval exceeds the range/,
  );
  assert.throws(() => intervalType('fortnight'), /Invalid interval qualifier/);
  assert.throws(
    () => convertInterval(
      interval(1n, 'interval day'),
      'interval year',
    ),
    /Cannot cast/,
  );
  assert.throws(
    () => intervalType('invalid'),
    /Invalid interval qualifier/,
  );
  assert.throws(() => multiUnitInterval([]), /Expected an interval value/);
  assert.throws(
    () => intervalText('not an interval', 1n), /Invalid interval literal/,
  );
  assert.throws(
    () => intervalField(interval(1n, 'interval year'), 'day'),
    /Cannot extract day/,
  );
});

test('formats calendar intervals and covers all supported interval units', () => {
  assert.throws(() => makeCalendarInterval(2_147_483_648n, 0n, 0n), {
    sqlCode: 'NUMERIC_OUT_OF_RANGE',
    message: 'Calendar interval months exceeds its supported range',
  });
  const calendar = makeCalendarInterval(12n, 2n, 3n);
  assert.equal(
    commonIntervalType('calendar_interval', 'interval day'),
    'calendar_interval',
  );
  assert.equal(
    commonIntervalType('interval year', 'interval day'), undefined,
  );
  assert.equal(
    formatInterval(calendar),
    "INTERVAL '12 MONTHS 2 DAYS 3 MICROSECONDS'",
  );
  const fields: readonly (
    'year' | 'month' | 'day' | 'hour' | 'minute' | 'second'
  )[] = ['year', 'month', 'day', 'hour', 'minute', 'second'];
  assert.deepEqual(
    fields.map((field) => intervalField(calendar, field)),
    [1n, 0n, 2n, 0n, 0n, 3n],
  );
  assert.equal(intervalField(interval(24n, 'interval year'), 'year'), 2n);
  assert.equal(
    intervalField(interval(172_800_000_000n, 'interval day'), 'day'), 2n,
  );
  assert.deepEqual(intervalText('3 milliseconds', 1n),
    interval(3_000n, 'interval second'));
  assert.throws(
    () => qualifiedInterval('invalid', 'interval second'),
    /Invalid second interval field/,
  );
  assert.throws(
    () => qualifiedInterval("INTERVAL '1' FORTNIGHT", 'interval day'),
    /Invalid interval qualifier/,
  );
});
