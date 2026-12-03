import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  formatSparkDateTime,
  parseSparkDate,
} from '../../../src/expression/spark-datetime-format.ts';
import { sparkScalar } from '../../../src/expression/spark-scalar.ts';
import type { SqlType, SqlValue } from '../../../src/values/values.ts';
import { date, decimal } from '../../../src/values/values.ts';
import {
  interval,
  makeCalendarInterval,
} from '../../../src/values/interval.ts';
import {
  addMonths,
  dateParts,
  dayOfYear,
  isoDayOfWeek,
  isoWeekOfYear,
  lastDayOfMonth,
  makeDate,
  castDate,
  formatDate,
} from '../../../src/values/values-date.ts';
import { timestamp } from '../../../src/values/timestamp.ts';

function scalar(
  name: string,
  args: readonly SqlType[],
  maxStringLength?: number,
  floatArguments?: readonly boolean[],
) {
  const result = sparkScalar(name, args, maxStringLength, floatArguments);
  assert(result, `Expected a Spark scalar for ${name}`);
  return result;
}

test('formats Spark date and timestamp patterns', () => {
  const leapDay = date('2024-02-29');
  assert.equal(
    formatSparkDateTime(
      leapDay,
      'y yy yyyy M MM MMM MMMM d dd D DDD E EEEE',
    ),
    '2024 24 2024 2 02 Feb February 29 29 60 060 Thu Thursday',
  );
  assert.equal(
    formatSparkDateTime(leapDay, "yyyy 'o''clock'"),
    "2024 o'clock",
  );
  assert.equal(
    formatSparkDateTime(
      timestamp('2024-02-29T23:07:08.123456789Z'),
      'H h mm ss.SSSSSSSSS a X XX XXX x xx xxx Z',
    ),
    '23 11 07 08.123456789 PM Z +0000 +00:00 Z +0000 +00:00 +0000',
  );
  assert.equal(
    formatSparkDateTime(timestamp('2024-02-29T01:07:08Z'), 'DDD a'),
    '060 AM',
  );
  assert.equal(
    formatSparkDateTime(
      timestamp('2024-02-29T23:07:08.123456789Z'),
      'SSSSSSSSSS',
    ),
    '1234567890',
  );
  assert.throws(() => formatSparkDateTime(leapDay, 'yyyy \'open'), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => formatSparkDateTime(leapDay, 'u'), {
    sqlCode: 'INVALID_ARGUMENT',
  });
});

test('parses Spark dates with numeric and day-of-year patterns', () => {
  assert.deepEqual(
    parseSparkDate('2024.2.29', 'yyyy.M.d'),
    date('2024-02-29'),
  );
  assert.deepEqual(parseSparkDate('24-060', 'yy-DDD'), date('2024-02-29'));
  assert.deepEqual(parseSparkDate('03-01', 'MM-dd'), date('1970-03-01'));
  assert.deepEqual(parseSparkDate('2024', 'yyyy'), date('2024-01-01'));
  assert.deepEqual(parseSparkDate('2024-366', 'yyyy-DDD'), date('2024-12-31'));
  assert.deepEqual(parseSparkDate('2000-366', 'yyyy-DDD'), date('2000-12-31'));
  assert.deepEqual(parseSparkDate('1900-365', 'yyyy-DDD'), date('1900-12-31'));
  assert.throws(() => parseSparkDate('1900-366', 'yyyy-DDD'), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => parseSparkDate('2023-366', 'yyyy-D'), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => parseSparkDate('2024-0', 'yyyy-D'), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => parseSparkDate('2024-02-30', 'yyyy-MM-dd'), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => parseSparkDate('2024-02-29', 'yyyy-MM-dd HH'), {
    sqlCode: 'INVALID_ARGUMENT',
  });
});

test('calculates Gregorian date parts, month ends, and ISO weeks', () => {
  assert.deepEqual(dateParts(date('1969-12-31')), {
    year: 1969, month: 12, day: 31,
  });
  assert.deepEqual(makeDate(2024, 2, 29), date('2024-02-29'));
  assert.deepEqual(addMonths(date('2024-01-31'), 1), date('2024-02-29'));
  assert.deepEqual(lastDayOfMonth(date('1900-02-01')), date('1900-02-28'));
  assert.deepEqual(lastDayOfMonth(date('2000-02-01')), date('2000-02-29'));
  assert.equal(isoDayOfWeek(date('1970-01-01')), 4);
  assert.equal(isoDayOfWeek(date('1969-12-28')), 7);
  assert.equal(dayOfYear(date('2024-02-29')), 60);
  assert.equal(dayOfYear(date('2023-12-31')), 365);
  assert.equal(isoWeekOfYear(date('2016-01-01')), 53);
  assert.equal(isoWeekOfYear(date('2019-12-30')), 1);
  assert.equal(
    formatDate(addMonths(castDate('0000-01-31'), -1)),
    '-000001-12-31',
  );
  assert.equal(formatDate(castDate('10000-01-01')), '+010000-01-01');
  assert.throws(() => makeDate(2023, 2, 29), { sqlCode: 'INVALID_ARGUMENT' });
  assert.throws(() => makeDate(2024, 13, 1), { sqlCode: 'INVALID_ARGUMENT' });
  assert.throws(
    () => makeDate(Number.MAX_SAFE_INTEGER, 1, 1),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
  assert.throws(
    () => date(Number.MAX_SAFE_INTEGER + 1),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
});

test('evaluates Spark date part, format, and conversion scalars', () => {
  const leapDay = date('2024-02-29');
  const dateParts: readonly (readonly [string, number])[] = [
    ['year', 2024],
    ['month', 2],
    ['day', 29],
    ['dayofmonth', 29],
    ['quarter', 1],
    ['dayofyear', 60],
    ['weekofyear', 9],
    ['dayofweek', 5],
    ['weekday', 3],
    ['hour', 0],
  ];
  for (const [name, expected] of dateParts) {
    assert.equal(scalar(name, ['date']).evaluate([leapDay]), expected);
  }
  assert.equal(
    scalar('hour', ['timestamp']).evaluate([
      timestamp('2024-02-29T23:07:08Z'),
    ]),
    23,
  );
  assert.equal(
    scalar('hour', ['string']).evaluate(['2024-02-29 23:07:08']),
    23,
  );
  assert.equal(
    scalar('date_format', ['date', 'string']).evaluate([
      leapDay, 'yyyy-MM-dd EEE',
    ]),
    '2024-02-29 Thu',
  );
  assert.equal(
    scalar('date_format', ['string', 'string']).evaluate([
      '2024-02-29 23:07:08', 'HH:mm:ss',
    ]),
    '23:07:08',
  );
  assert.equal(
    scalar('date_format', ['timestamp', 'string']).evaluate([
      timestamp('2024-02-29T23:07:08Z'), 'HH:mm:ss',
    ]),
    '23:07:08',
  );
  assert.equal(
    scalar('date_format', ['string', 'string']).evaluate([
      '2024-02-29', 'yyyy-MM-dd',
    ]),
    '2024-02-29',
  );
  assert.deepEqual(
    scalar('to_date', ['string', 'string']).evaluate([
      '2024-02-29', 'yyyy-MM-dd',
    ]),
    leapDay,
  );
  assert.equal(
    scalar('to_date', ['string', 'string']).evaluate(['invalid', 'yyyy-MM-dd']),
    null,
  );
  assert.deepEqual(
    scalar('to_date', ['string']).evaluate(['2024-02-29']),
    leapDay,
  );
  assert.deepEqual(scalar('last_day', ['date']).evaluate([leapDay]), leapDay);
  assert.deepEqual(
    scalar('make_date', ['integer', 'integer', 'integer'])
      .evaluate([2024, 2, 29]),
    leapDay,
  );
  assert.equal(
    scalar('make_date', ['integer', 'integer', 'integer'])
      .evaluate([2023, 2, 29]),
    null,
  );
  assert.deepEqual(
    scalar('next_day', ['date', 'string']).evaluate([leapDay, 'MONDAY']),
    date('2024-03-04'),
  );
  assert.deepEqual(
    scalar('next_day', ['date', 'string']).evaluate([leapDay, 'THURSDAY']),
    date('2024-03-07'),
  );
  assert.equal(
    scalar('next_day', ['date', 'string']).evaluate([leapDay, 'noday']),
    null,
  );
  assert.equal(
    scalar('next_day', ['date', 'unknown']).evaluate([leapDay, 1]),
    null,
  );
});

test('evaluates Spark month differences and collection scalars', () => {
  const monthsBetween = scalar('months_between', ['date', 'date', 'boolean']);
  const precise = monthsBetween.evaluate([
    date('2024-02-15'), date('2024-01-01'), false,
  ]);
  assert.equal(typeof precise, 'number');
  assert(precise > 1.4 && precise < 1.5);
  assert.equal(
    scalar('months_between', ['date', 'date']).evaluate([
      date('2024-02-29'), date('2024-01-31'),
    ]),
    1,
  );
  const timestampMonths = scalar(
    'months_between', ['timestamp', 'timestamp', 'boolean'],
  ).evaluate([
    timestamp('2024-02-15T12:00:00'),
    timestamp('2024-01-01T01:00:00'),
    false,
  ]);
  assert.equal(typeof timestampMonths, 'number');
  const stringMonths = scalar(
    'months_between', ['string', 'string', 'boolean'],
  ).evaluate([
    '2024-02-15 12:00:00', '2024-01-01 01:00:00', false,
  ]);
  assert.equal(typeof stringMonths, 'number');

  assert.deepEqual(scalar('array', ['integer', 'string']).evaluate([1, 'x']), {
    kind: 'list', elements: [1, 'x'],
  });
  assert.deepEqual(scalar('struct', ['integer', 'string']).evaluate([1, 'x']), {
    kind: 'struct', fields: { col1: 1, col2: 'x' },
  });
  const arrayContains = scalar('array_contains', ['list', 'integer']);
  assert.equal(arrayContains.evaluate([
    { kind: 'list', elements: [1, null] }, 1,
  ]), true);
  assert.equal(arrayContains.evaluate([
    { kind: 'list', elements: [2, null] }, 1,
  ]), null);
  assert.equal(arrayContains.evaluate([
    { kind: 'list', elements: [2] }, 1,
  ]), false);
  assert.throws(
    () => arrayContains.evaluate([1, 1]),
    { sqlCode: 'INVALID_ARGUMENT' },
  );
});

test(
  'evaluates Spark string extensions through their scalar dispatcher',
  () => {
    assert.equal(
      scalar('startswith', ['string', 'string']).evaluate(['hello', 'he']),
      true,
    );
    assert.equal(
      scalar('endswith', ['string', 'string']).evaluate(['hello', 'lo']),
      true,
    );
    assert.equal(
      scalar('contains', ['string', 'string']).evaluate(['hello', 'ell']),
      true,
    );
    assert.equal(
      scalar('instr', ['string', 'string']).evaluate(['hello', 'll']),
      3,
    );
    assert.equal(
      scalar('locate', ['string', 'string']).evaluate(['b', 'abc']),
      2,
    );
    assert.equal(scalar('locate', ['string', 'string', 'integer'])
      .evaluate(['b', 'abc', 0]), 0);
    assert.equal(
      scalar('position', ['string', 'string']).evaluate(['c', 'abc']),
      3,
    );
    assert.equal(
      scalar('left', ['string', 'integer']).evaluate(['😀abc', 2]),
      '😀a',
    );
    assert.equal(
      scalar('right', ['string', 'integer']).evaluate(['😀abc', 2]),
      'bc',
    );
  assert.equal(scalar('left', ['string', 'integer']).evaluate(['abc', 0]), '');
  assert.equal(
    scalar('right', ['string', 'integer']).evaluate(['abc', -1]),
    '',
  );
    assert.equal(
      scalar('initcap', ['string']).evaluate(['hELLO world']),
      'Hello World',
    );
    assert.equal(scalar('ascii', ['string']).evaluate(['A']), 65);
    assert.equal(scalar('ascii', ['string']).evaluate(['']), 0);
    assert.equal(
      scalar('ascii', ['double'], undefined, [true]).evaluate([65]),
      54,
    );
    assert.equal(
      scalar('left', ['double', 'integer'], undefined, [true])
        .evaluate([1.25, 4]),
      '1.25',
    );
    assert.equal(
      scalar('initcap', ['double'], undefined, [true]).evaluate([1.25]),
      '1.25',
    );
    assert.equal(scalar('chr', ['integer']).evaluate([0x1f600]), '😀');
    assert.equal(scalar('chr', ['integer']).evaluate([-1]), '');
    assert.equal(scalar('octet_length', ['string']).evaluate(['é']), 2);
    assert.equal(
      scalar('octet_length', ['double'], undefined, [true]).evaluate([1.25]),
      4,
    );
    assert.equal(scalar('lpad', ['string', 'integer', 'string'])
      .evaluate(['ab', 5, 'xy']), 'xyxab');
    assert.equal(scalar('rpad', ['string', 'integer'])
      .evaluate(['ab', 4]), 'ab  ');
    assert.equal(scalar('split_part', ['string', 'string', 'integer'])
      .evaluate(['a,b,c', ',', -1]), 'c');
    assert.throws(() => scalar('split_part', ['string', 'string', 'integer'])
      .evaluate(['a,b', ',', 0]), { sqlCode: 'INVALID_ARGUMENT' });
    assert.equal(scalar('translate', ['string', 'string', 'string'])
      .evaluate(['bar', 'abc', '123']), '21r');
    assert.equal(
      scalar('repeat', ['string', 'integer']).evaluate(['ab', 2]),
      'abab',
    );
    assert.equal(scalar('substr', ['string', 'integer', 'integer'])
      .evaluate(['😀abcd', 2, 2]), 'ab');
    assert.equal(
      scalar('substr', ['double', 'integer'], undefined, [true])
        .evaluate([1.25, 1]),
      '1.25',
    );
    assert.equal(scalar('reverse', ['string']).evaluate(['a😀']), '😀a');
    assert.deepEqual(scalar('reverse', ['list']).evaluate([
      { kind: 'list', elements: [1, 2] },
    ]), { kind: 'list', elements: [2, 1] });
    assert.equal(scalar('concat_ws', ['string', 'list']).evaluate([
      '-', { kind: 'list', elements: ['a', null, 'b'] },
    ]), 'a-b');
    assert.equal(sparkScalar('unregistered_function', []), undefined);
    assert.equal(typeof scalar('hash', ['integer']).evaluate([1]), 'number');
    assert.throws(
      () => scalar('left', ['string', 'integer'], 2).evaluate(['abc', 3]),
      { sqlCode: 'LIMIT_EXCEEDED' },
    );
    assert.equal(
      scalar('startswith', ['double', 'double'], undefined, [true, false])
        .evaluate([1.23456789, 1.23456789]),
      false,
    );
    const empty = scalar('reverse', ['string']).evaluate(['']);
    assert.equal(empty, '');
    assert.equal(
      scalar('position', ['string', 'string']).evaluate(['z', 'abc']),
      0,
    );
    assert.equal(
      scalar('locate', ['string', 'string', 'integer'])
        .evaluate(['b', 'abc', 9]),
      0,
    );
    const floating: SqlValue = 1.25;
    assert.equal(
      scalar('concat_ws', ['string', 'double'], undefined, [false, true])
        .evaluate(['-', floating]),
      '1.25',
    );
  },
);

test('covers Spark arithmetic scalar edge cases', () => {
  assert.equal(scalar('pmod', ['integer', 'integer']).evaluate([-5, 3]), 1);
  assert.equal(scalar('pmod', ['integer', 'integer']).evaluate([-5, -3]), 1);
  assert.deepEqual(
    scalar('pmod', ['decimal', 'decimal']).evaluate([
      decimal('-5'), decimal('3'),
    ]),
    decimal('1'),
  );
  assert.throws(
    () => scalar('pmod', ['integer', 'integer']).evaluate([5, 0]),
    { sqlCode: 'DIVISION_BY_ZERO' },
  );
  assert.equal(
    scalar('try_divide', ['integer', 'integer']).evaluate([1, 0]),
    null,
  );
  assert.deepEqual(
    scalar('try_divide', ['interval day', 'integer']).evaluate([
      interval(172_800_000_000n, 'interval day'), 2,
    ]),
    {
      kind: 'interval',
      type: 'interval day to second',
      value: 86_400_000_000n,
    },
  );
  assert.equal(
    scalar('try_divide', ['integer', 'string']).evaluate([1, '2']),
    0.5,
  );
  assert.equal(scalar('floor', ['double']).evaluate([Number.NaN]), 0n);
  assert.equal(
    scalar('ceil', ['double']).evaluate([Infinity]),
    (1n << 63n) - 1n,
  );
  assert.equal(
    scalar('floor', ['double']).evaluate([-Infinity]),
    -(1n << 63n),
  );
  assert.deepEqual(
    scalar('floor', ['decimal', 'integer']).evaluate([decimal('1.2'), 3]),
    decimal('1.2'),
  );
  assert.deepEqual(
    scalar('ceil', ['double', 'integer']).evaluate([-1.2, 0]),
    decimal(-1n),
  );
  assert.equal(scalar('floor', ['double']).evaluate([-1.2]), -2n);
  assert.equal(scalar('floor', ['string']).evaluate(['-1.2']), -2n);
  assert.deepEqual(
    scalar('floor', ['decimal', 'integer']).evaluate([decimal('1.2'), -39]),
    decimal(0n),
  );
  assert.throws(
    () => scalar('ceil', ['decimal', 'integer'])
      .evaluate([decimal('1.2'), -39]),
    { sqlCode: 'NUMERIC_OUT_OF_RANGE' },
  );
  assert.throws(
    () => scalar('floor', ['decimal', 'integer'])
      .evaluate([decimal('-1.2'), -39]),
    { sqlCode: 'NUMERIC_OUT_OF_RANGE' },
  );
  assert.deepEqual(
    scalar('ceil', ['decimal', 'integer'])
      .evaluate([decimal('-1.2'), -39]),
    decimal(0n),
  );
  assert.deepEqual(
    scalar('floor', ['decimal', 'integer'])
      .evaluate([decimal('1.2'), -39]),
    decimal(0n),
  );
  assert.deepEqual(
    scalar('floor', ['decimal']).evaluate([decimal('-1.2')]),
    decimal(-2n),
  );
  assert.deepEqual(
    scalar('ceil', ['decimal']).evaluate([decimal('-1.2')]),
    decimal(-1n),
  );
});

test('builds calendar intervals from optional fields and fractional seconds', () => {
  const empty = scalar('make_interval', []);
  assert.deepEqual(empty.evaluate([]), makeCalendarInterval(0n, 0n, 0n));
  assert.deepEqual(
    scalar('make_interval', Array.from({ length: 6 }, () => 'integer'))
      .evaluate([1, 2, 3, 4, 5, 6]),
    makeCalendarInterval(14n, 25n, 18_360_000_000n),
  );

  const numericSeconds = scalar('make_interval', [
    'integer', 'integer', 'integer', 'integer', 'integer', 'integer', 'double',
  ]);
  assert.deepEqual(
    numericSeconds.evaluate([1, 2, 3, 4, 5, 6, 7.5]),
    makeCalendarInterval(14n, 25n, 18_367_500_000n),
  );
  const decimalSeconds = scalar('make_interval', [
    'integer', 'integer', 'integer', 'integer', 'integer', 'integer', 'decimal',
  ]);
  assert.deepEqual(
    decimalSeconds.evaluate([0, 0, 0, 0, 0, 0, decimal('1.234567')]),
    makeCalendarInterval(0n, 0n, 1_234_567n),
  );
  assert.throws(
    () => numericSeconds.evaluate([0, 0, 0, 0, 0, 0, Infinity]),
    { sqlCode: 'NUMERIC_OUT_OF_RANGE' },
  );
});

test('evaluates signed, NaN, and numeric and temporal sequence scalars', () => {
  assert.equal(scalar('sign', ['double']).evaluate([-2.5]), -1);
  assert.equal(scalar('sign', ['double']).evaluate([Number.NaN]), Number.NaN);
  assert.equal(scalar('signum', ['bigint']).evaluate([2n]), 1n);
  assert.equal(scalar('signum', ['bigint']).evaluate([-2n]), -1n);
  assert.equal(scalar('signum', ['bigint']).evaluate([0n]), 0n);
  assert.deepEqual(
    scalar('sign', ['decimal']).evaluate([decimal('-0.01')]),
    decimal(-1n),
  );
  assert.deepEqual(
    scalar('sign', ['decimal']).evaluate([decimal('0.01')]),
    decimal(1n),
  );
  assert.deepEqual(
    scalar('sign', ['decimal']).evaluate([decimal('0')]),
    decimal(0n),
  );
  assert.equal(scalar('sign', ['string']).evaluate(['NaN']), Number.NaN);
  assert.equal(scalar('isnan', ['double']).evaluate([Number.NaN]), true);
  assert.equal(scalar('isnan', ['string']).evaluate(['1.5']), false);
  assert.equal(scalar('isnan', ['double']).evaluate([null]), null);
  assert.throws(
    () => scalar('sign', ['integer']).evaluate([date('2024-01-01')]),
    { sqlCode: 'INVALID_ARGUMENT', message: /expects a numeric value/ },
  );
  assert.throws(
    () => scalar('date_format', ['date', 'string'])
      .evaluate([date('2024-01-01'), 1]),
    { sqlCode: 'INVALID_ARGUMENT', message: /string pattern/ },
  );
  assert.throws(
    () => scalar('to_date', ['date', 'string'])
      .evaluate([date('2024-01-01'), 1]),
    { sqlCode: 'INVALID_ARGUMENT', message: /string pattern/ },
  );
  assert.equal(scalar('floor', ['bigint']).evaluate([-2n]), -2n);

  const numericSequence = scalar('sequence', ['integer', 'integer']);
  assert.deepEqual(numericSequence.evaluate([1, 4]), {
    kind: 'list', elements: [1, 2, 3, 4],
  });
  assert.throws(
    () => numericSequence.evaluate([1, 1_000_001]),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /SEQUENCE exceeds 1000000 elements/,
    },
  );
  assert.deepEqual(numericSequence.evaluate([4, 1]), {
    kind: 'list', elements: [4, 3, 2, 1],
  });
  assert.deepEqual(
    scalar('sequence', ['bigint', 'bigint']).evaluate([1n, 2n]),
    { kind: 'list', elements: [1n, 2n] },
  );
  assert.deepEqual(
    scalar('sequence', ['timestamptz', 'timestamptz']).evaluate([
      timestamp('2024-01-01T00:00:00Z', true),
      timestamp('2024-01-02T00:00:00Z', true),
    ]),
    {
      kind: 'list',
      elements: [
        timestamp('2024-01-01T00:00:00Z', true),
        timestamp('2024-01-02T00:00:00Z', true),
      ],
    },
  );
  assert.deepEqual(
    scalar('sequence', ['integer', 'integer', 'integer'])
      .evaluate([1, 5, 2]),
    { kind: 'list', elements: [1, 3, 5] },
  );
  assert.equal(numericSequence.evaluate([1, null]), null);
  assert.throws(
    () => scalar('sequence', ['integer', 'integer', 'integer'])
      .evaluate([1, 5, 0]),
    { sqlCode: 'INVALID_ARGUMENT', message: /step cannot be zero/ },
  );
  assert.throws(
    () => scalar('sequence', ['integer', 'integer', 'integer'])
      .evaluate([1, 5, -1]),
    { sqlCode: 'INVALID_ARGUMENT', message: /must move toward/ },
  );
  assert.throws(
    () => scalar('sequence', ['double', 'double', 'double'])
      .evaluate([1e16, 1e16 + 2, 1]),
    { sqlCode: 'INVALID_ARGUMENT', message: /does not advance/ },
  );

  assert.deepEqual(
    scalar('sequence', ['date', 'date']).evaluate([
      date('2024-01-01'), date('2024-01-03'),
    ]),
    {
      kind: 'list',
      elements: [date('2024-01-01'), date('2024-01-02'), date('2024-01-03')],
    },
  );
  assert.deepEqual(
    scalar('sequence', ['date', 'timestamp']).evaluate([
      date('2024-01-01'), timestamp('2024-01-03T00:00:00'),
    ]),
    {
      kind: 'list',
      elements: [
        timestamp('2024-01-01T00:00:00'),
        timestamp('2024-01-02T00:00:00'),
        timestamp('2024-01-03T00:00:00'),
      ],
    },
  );
  assert.deepEqual(
    scalar('sequence', ['timestamp', 'date']).evaluate([
      timestamp('2024-01-03T00:00:00'), date('2024-01-01'),
    ]),
    {
      kind: 'list',
      elements: [
        timestamp('2024-01-03T00:00:00'),
        timestamp('2024-01-02T00:00:00'),
        timestamp('2024-01-01T00:00:00'),
      ],
    },
  );
  assert.deepEqual(
    scalar('sequence', ['date', 'timestamptz']).evaluate([
      date('2024-01-01'), timestamp('2024-01-03T00:00:00Z', true),
    ]),
    {
      kind: 'list',
      elements: [
        timestamp('2024-01-01T00:00:00Z', true),
        timestamp('2024-01-02T00:00:00Z', true),
        timestamp('2024-01-03T00:00:00Z', true),
      ],
    },
  );
  assert.deepEqual(
    scalar('sequence', ['date', 'date', 'interval day']).evaluate([
      date('2024-01-01'), date('2024-01-05'),
      interval(172_800_000_000n, 'interval day'),
    ]),
    {
      kind: 'list',
      elements: [date('2024-01-01'), date('2024-01-03'), date('2024-01-05')],
    },
  );
  assert.deepEqual(
    scalar('sequence', ['date', 'date', 'interval day']).evaluate([
      date('2024-01-03'), date('2024-01-01'),
      interval(-86_400_000_000n, 'interval day'),
    ]),
    {
      kind: 'list',
      elements: [date('2024-01-03'), date('2024-01-02'), date('2024-01-01')],
    },
  );
  assert.throws(
    () => scalar('sequence', ['date', 'date', 'interval day']).evaluate([
      date('2024-01-01'), date('2024-01-02'), interval(0n, 'interval day'),
    ]),
    { sqlCode: 'INVALID_ARGUMENT', message: /step cannot be zero/ },
  );
  assert.throws(
    () => scalar('sequence', ['date', 'date', 'integer']),
    {
      sqlCode: 'INVALID_ARGUMENT',
      message: /temporal step must be an interval/,
    },
  );
  assert.deepEqual(
    scalar('sequence', ['timestamp', 'timestamp']).evaluate([
      timestamp('2024-01-03T00:00:00'),
      timestamp('2024-01-01T00:00:00'),
    ]),
    {
      kind: 'list',
      elements: [
        timestamp('2024-01-03T00:00:00'),
        timestamp('2024-01-02T00:00:00'),
        timestamp('2024-01-01T00:00:00'),
      ],
    },
  );
  const monthly = scalar('sequence', ['date', 'date', 'calendar_interval']);
  assert.deepEqual(
    monthly.evaluate([
      date('2024-01-01'), date('2024-03-01'),
      makeCalendarInterval(1n, 0n, 0n),
    ]),
    {
      kind: 'list',
      elements: [date('2024-01-01'), date('2024-02-01'), date('2024-03-01')],
    },
  );
  assert.deepEqual(
    monthly.evaluate([
      date('2024-03-01'), date('2024-01-01'),
      makeCalendarInterval(-1n, 0n, 0n),
    ]),
    {
      kind: 'list',
      elements: [date('2024-03-01'), date('2024-02-01'), date('2024-01-01')],
    },
  );
  assert.throws(
    () => monthly.evaluate([
      date('2024-01-01'), date('2024-03-01'),
      makeCalendarInterval(0n, 0n, 0n),
    ]),
    { sqlCode: 'INVALID_ARGUMENT', message: /step cannot be zero/ },
  );
});
