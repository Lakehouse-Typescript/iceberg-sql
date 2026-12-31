import assert from 'node:assert/strict';
import { test } from 'node:test';
import { file } from '../../../src/values/values-file.ts';
import {
  addMonths,
  castDate,
  dateParts,
  dateYear,
  formatDate,
  isoWeekOfYear,
} from '../../../src/values/values-date.ts';
import { interval } from '../../../src/values/interval.ts';
import { decimalLiteral } from '../../../src/values/decimal-type.ts';
import {
  sparkDoubleString,
  sparkFloatString,
} from '../../../src/values/values-string.ts';
import {
  formatTimestamp,
  shiftMonths,
  timestamp,
  timestampDay,
  timestampMillis,
  timestampParts,
  timestampText,
} from '../../../src/values/timestamp.ts';
import { asDecimal } from '../../../src/values/values-core.ts';
import {
  binary,
  castInteger,
  compare,
  comparisonCoercion,
  date,
  decimal,
  decimalAtScale,
  equal,
  exactInteger,
  formatDecimal,
  power10,
  prepareMembership,
  promoteValue,
  roundDecimal,
  signedInteger,
  sqlNumber,
  sqlString,
  time,
  truth,
} from '../../../src/values/values.ts';

function uncheckedInterval(value: bigint, type: string): unknown {
  return Reflect.apply(interval, undefined, [value, type]);
}

test('validates value conversions and Gregorian date boundaries', () => {
  assert.equal(
    decimalLiteral('9'.repeat(38)).coefficient,
    BigInt('9'.repeat(38)),
  );
  assert.throws(() => decimalLiteral('9'.repeat(39)), {
    sqlCode: 'NUMERIC_OUT_OF_RANGE',
  });
  assert.throws(() => uncheckedInterval(1n, 'interval invalid'), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => decimal(1n, -1), /Invalid decimal/);
  assert.throws(() => decimal('1e10001'), /Decimal exponent/);
  assert.deepEqual(decimal('12e3'), decimal(12_000n));
  assert.throws(() => decimalAtScale(decimal('1'), 2, 2), /target precision/);
  assert.deepEqual(decimalAtScale(decimal(0n), 2, 2), decimal(0n, 2));
  const decimalScaleCases: readonly (readonly [number, number])[] = [
    [0, 0], [39, 0], [1.5, 0], [2, -1], [2, 3], [2, Number.NaN],
  ];
  for (const [precision, scale] of decimalScaleCases) {
    assert.throws(
      () => decimalAtScale(decimal(0n), precision, scale),
      { sqlCode: 'INVALID_ARGUMENT' },
    );
  }
  assert.throws(
    () => decimalAtScale(decimal('1.25'), 3, 0),
    /target scale/,
  );
  assert.deepEqual(roundDecimal(decimal('1.2345'), -2), decimal(0n));
  assert.equal(formatDecimal(decimal('-12.30')), '-12.30');

  assert.equal(castInteger(2.9, 8), 2n);
  assert.equal(castInteger(' -17 ', 8), -17n);
  assert.throws(() => castInteger('2.5', 8), /Invalid integer/);
  assert.throws(() => signedInteger(128n, 8), /signed 8-bit range/);
  assert.throws(() => exactInteger(decimal('1.5')), /exact integer/);
  assert.throws(() => exactInteger('1.5'), /exact integer/);
  assert.throws(() => asDecimal(Number.NaN), /decimal-compatible/);
  assert.equal(sqlNumber(decimal('1.25')), 1.25);
  assert.throws(() => sqlNumber('1'), /numeric value/);
  assert.equal(power10(39), 10n ** 39n);

  assert.deepEqual(
    promoteValue(date('2024-02-29'), 'timestamp'),
    timestampText('2024-02-29'),
  );
  assert.deepEqual(
    promoteValue('2024-02-29 12:30:00', 'timestamp'),
    timestampText('2024-02-29 12:30:00'),
  );
  assert.equal(sqlString(3.5, 'double'), '3.5');
  assert.equal(promoteValue(7n, 'calendar_interval'), 7n);
  assert.deepEqual(
    promoteValue(interval(3n, 'interval day'), 'calendar_interval'),
    {
      kind: 'interval',
      type: 'calendar_interval',
      months: 0n,
      days: 0n,
      microseconds: 3n,
    },
  );

  assert.deepEqual(promoteValue('2024-02-29', 'date'), {
    kind: 'date', day: 19782,
  });
  assert.equal(promoteValue('true', 'boolean'), true);
  assert.equal(promoteValue(null, 'bigint'), null);
  assert.deepEqual(asDecimal(1.25), decimal('1.25'));

  assert.deepEqual(date('2000-02-29'), castDate('2000-2-29T12:30:00'));
  assert.equal(comparisonCoercion(['date', 'timestamp']), 'timestamp');
  assert.equal(
    comparisonCoercion(['timestamp', 'timestamptz']), 'timestamptz',
  );
  assert.equal(dateParts(castDate('2024')).year, 2024);
  assert.deepEqual(dateParts(castDate('2024-2')), {
    year: 2024, month: 2, day: 1,
  });
  assert.equal(dateYear(castDate('-0001-12-31')), -1);
  const earlyIsoWeeks: readonly (readonly [string, number])[] = [
    ['2021-01-01', 53],
    ['2021-01-04', 1],
    ['2016-01-01', 53],
    ['2020-01-01', 1],
    ['2020-12-31', 53],
    ['2021-12-31', 52],
  ];
  for (const [value, expected] of earlyIsoWeeks) {
    assert.equal(isoWeekOfYear(date(value)), expected, value);
  }
  assert.equal(formatDate(date('0001-01-02')), '0001-01-02');
  assert.equal(formatDate(castDate('-0001-12-31')), '-000001-12-31');
  assert.equal(formatDate(castDate('+010000')), '+010000-01-01');

  for (const value of [1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => date(value), { sqlCode: 'INVALID_ARGUMENT' });
  }
  assert.throws(
    () => addMonths(date(Number.MAX_SAFE_INTEGER), 1),
    { sqlCode: 'INVALID_ARGUMENT', message: /outside the supported range/ },
  );
  for (const value of [
    '2024-2-01', '2024-00-01', '2024-13-01', '2024-02-00',
    '1900-02-29',
  ]) {
    assert.throws(() => date(value), { sqlCode: 'INVALID_ARGUMENT' });
  }
  assert.deepEqual(dateParts(addMonths(date('2024-01-31'), 1)), {
    year: 2024, month: 2, day: 29,
  });
  assert.deepEqual(dateParts(addMonths(date('0000-01-31'), -1)), {
    year: -1, month: 12, day: 31,
  });
  assert.throws(() => addMonths(date(Number.MIN_SAFE_INTEGER), -1), {
    sqlCode: 'INVALID_ARGUMENT',
    message: /outside the supported range/,
  });
  const lateIsoWeeks: readonly (readonly [string, number])[] = [
    ['2000-07-01', 26],
    ['1900-07-01', 26],
    ['2020-07-01', 27],
    ['2019-12-30', 1],
  ];
  for (const [value, expected] of lateIsoWeeks) {
    assert.equal(isoWeekOfYear(date(value)), expected, value);
  }
  for (const value of ['not-a-date', '2024-13', '2024-02-30']) {
    assert.throws(() => castDate(value), { sqlCode: 'INVALID_ARGUMENT' });
  }

  assert.equal(
    formatTimestamp(timestamp('1969-12-31T23:59:59.120000000Z')),
    '1969-12-31T23:59:59.12',
  );
  assert.equal(formatTimestamp(timestamp(0n)), '1970-01-01T00:00:00');
  assert.equal(
    formatTimestamp(timestamp('-000001-01-01T00:00:00')),
    '-000001-01-01T00:00:00',
  );
  assert.equal(
    formatTimestamp(timestamp('+010000-01-01T00:00:00')),
    '+010000-01-01T00:00:00',
  );
  assert.throws(() => timestamp('not a timestamp'), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.deepEqual(
    timestampText('2024-2-3'),
    timestamp('2024-02-03T00:00:00'),
  );
  assert.deepEqual(
    timestampText('2024-2-3', true),
    timestamp('2024-02-03T00:00:00Z', true),
  );
  assert.deepEqual(
    timestampText('2024-05-06T07:08:09Z'),
    timestamp('2024-05-06T07:08:09'),
  );
  assert.deepEqual(
    timestampText('2024-05-06 07:08:09 UTC+5:30', true),
    timestamp('2024-05-06T07:08:09+05:30', true),
  );
  assert.deepEqual(
    timestampText('2024-05-06T07:08:09 GMT-0400', true),
    timestamp('2024-05-06T07:08:09-04:00', true),
  );
  assert.deepEqual(
    timestampText('2024-05-06T07:08:09 America/New_York', true),
    timestamp('2024-05-06T07:08:09-04:00', true),
  );
  assert.deepEqual(
    timestampText('2024-05-06T07:08:09 Europe/Paris', true),
    timestamp('2024-05-06T07:08:09+02:00', true),
  );
  assert.deepEqual(
    timestampText('1900-01-01T00:00:00 Europe/Paris', true),
    timestamp('1900-01-01T00:00:00+00:09:21', true),
  );
  assert.deepEqual(
    timestampText('2024-01-06T07:08:09 America/New_York', true),
    timestamp('2024-01-06T07:08:09-05:00', true),
  );
  assert.deepEqual(
    timestampText('2024-03-10T02:30:00 America/New_York', true),
    timestamp('2024-03-10T02:30:00-05:00', true),
  );
  assert.deepEqual(
    timestampText('2024-10-27T02:30:00 Europe/Berlin', true),
    timestamp('2024-10-27T02:30:00+02:00', true),
  );
  assert.deepEqual(
    timestampText('2024-05-06T07:08:09 UT+01:02:03', true),
    timestamp('2024-05-06T07:08:09+01:02:03', true),
  );
  assert.deepEqual(
    timestampText('2024-05-06T07:08:09 UTC+5', true),
    timestamp('2024-05-06T07:08:09+05:00', true),
  );
  assert.deepEqual(
    timestampText('2024-05-06T07:08:09 UTC+05:30'),
    timestamp('2024-05-06T07:08:09'),
  );
  for (const value of [
    '2024-01-01 UTC+2',
    '2024-01-01T00:00:00 UTC+18:01',
    '2024-01-01T00:00:00 UTC+19',
    '2024-01-01T00:00:00 GMT+18:00:01',
    '2024-01-01T00:00:00 UT+1:60',
    '2024-01-01T00:00:00 No/SuchZone',
  ]) {
    assert.throws(() => timestampText(value, true), {
      sqlCode: 'INVALID_ARGUMENT',
    });
  }
  assert.equal(
    formatTimestamp(timestamp('2024-05-06T07:08:09+01:02:03')),
    '2024-05-06T06:06:06',
  );
  const precise = timestamp('2024-05-06T07:08:09.123456789');
  assert.equal(timestampMillis(precise),
    BigInt(Date.parse('2024-05-06T07:08:09.123Z')));
  assert.equal(timestampDay(timestamp('1969-12-31T23:59:59.999999999Z')), -1);
  assert.deepEqual(timestampParts(precise), {
    year: 2024,
    month: 5,
    day: 6,
    hour: 7,
    minute: 8,
    second: 9_123_456_789n,
  });
  const monthShiftCases: readonly (readonly [string, bigint, string])[] = [
    ['2024-01-31T00:00:00', 1n, '2024-02-29T00:00:00'],
    ['2023-01-31T00:00:00', 1n, '2023-02-28T00:00:00'],
    ['2000-01-31T00:00:00', 1n, '2000-02-29T00:00:00'],
    ['1900-01-31T00:00:00', 1n, '1900-02-28T00:00:00'],
    ['2024-03-31T00:00:00', 1n, '2024-04-30T00:00:00'],
  ];
  for (const [source, months, expected] of monthShiftCases) {
    const shifted = shiftMonths(timestamp(source).epochNanoseconds, months);
    assert.equal(formatTimestamp(timestamp(shifted)), expected);
  }
  for (const value of [
    '2024-01-01T24:00:00',
    '2024-01-01T00:00:00+24:00',
    '2024-01-01T00:00:00+00:60',
    '2024-01-01T00:00:00+00:00:60',
    '2024-01-01T00:00:00+18:01',
    '2024-01-01T00:00:00-18:01',
    '2024-01-01T00:00:00+18:00:01',
    '2024-01-01T00:00:00-18:00:01',
    '2024-01-01T00:00:00+23:59',
    '2024-01-01T00:00:00-23:59',
  ]) {
    assert.throws(() => timestamp(value), { sqlCode: 'INVALID_ARGUMENT' });
  }
  for (const offset of ['+18:00', '-18:00']) {
    assert.doesNotThrow(() =>
      timestamp(`2024-01-01T00:00:00${offset}`, true)
    );
  }
});

test('accepts compact and hour-only timestamp offsets', () => {
  const offsets: readonly (readonly [string, string])[] = [
    ['+00', '+00:00'],
    ['+1', '+01:00'],
    ['+1:30', '+01:30'],
    ['-07', '-07:00'],
    ['+0700', '+07:00'],
    ['-0530', '-05:30'],
    ['+000921', '+00:09:21'],
  ];
  for (const [compact, expanded] of offsets) {
    const base = '2024-05-06T07:08:09.123456789';
    assert.deepEqual(timestamp(base + compact), timestamp(base + expanded));
    assert.deepEqual(
      timestampText(base + compact, true),
      timestampText(base + expanded, true),
    );
    assert.deepEqual(timestampText(base + compact), timestamp(base));
  }
  for (const offset of [
    '+1860', '-1801', '+19', '+0760', '+12345', '+0130:15', '+01:3015',
  ]) {
    const input = '2024-05-06T07:08:09' + offset;
    const invalid = { sqlCode: 'INVALID_ARGUMENT' };
    assert.throws(() => timestamp(input), invalid);
    assert.throws(() => timestampText(input, true), invalid);
    assert.throws(() => timestampText(input, false), invalid);
  }
});

test('formats Spark floating-point values', () => {
  const doubleCases: readonly (readonly [number, string])[] = [
    [Number.NaN, 'NaN'],
    [Infinity, 'Infinity'],
    [-Infinity, '-Infinity'],
    [-0, '-0.0'],
    [0, '0.0'],
    [1e7, '1.0E7'],
    [1.25e7, '1.25E7'],
    [1e-4, '1.0E-4'],
    [3, '3.0'],
    [1.25, '1.25'],
  ];
  for (const [value, expected] of doubleCases) {
    assert.equal(sparkDoubleString(value), expected);
  }
  const floatCases: readonly (readonly [number, string])[] = [
    [Number.NaN, 'NaN'],
    [Infinity, 'Infinity'],
    [-Infinity, '-Infinity'],
    [-0, '-0.0'],
    [0, '0.0'],
    [1e7, '1.0E7'],
    [1.25e7, '1.25E7'],
    [1e-4, '1.0E-4'],
    [Math.fround(1e-45), '1.4E-45'],
    [3, '3.0'],
    [0.1, '0.1'],
  ];
  for (const [value, expected] of floatCases) {
    assert.equal(sparkFloatString(value), expected);
  }
});

test('formats supported nested values and rejects opaque text conversions', () => {
  assert.throws(() => time(-1n), /within one day/);
  assert.equal(sqlString(time(0n)), '00:00:00');
  assert.equal(sqlString(time(123456n)), '00:00:00.123456');
  assert.equal(sqlString(binary(new Uint8Array([65, 66]))), 'AB');
  const bytes = new TextEncoder().encode('\uFEFFhello');
  assert.equal(sqlString(binary(bytes)), '\uFEFFhello');
  assert.match(sqlString({
    kind: 'struct', fields: { item: { kind: 'list', elements: [1, null] } },
  }), /\[1, null\]/);
  assert.equal(sqlString({
    kind: 'map', entries: [['key', interval(2n, 'interval day')]],
  }).includes('key ->'), true);
  assert.equal(sqlString({
    kind: 'struct',
    fields: {
      number: 3,
      numbers: { kind: 'list', elements: [2, null] },
      mapping: { kind: 'map', entries: [[4, 5]] },
    },
  }, {
    type: 'struct',
    fields: [
      { name: 'number', type: 'double' },
      { name: 'numbers', type: { type: 'list', element: 'double' } },
      {
        name: 'mapping',
        type: { type: 'map', key: 'double', value: 'double' },
      },
    ],
  }), '{3.0, [2.0, null], {4.0 -> 5.0}}');
  assert.throws(() => sqlString({
    kind: 'variant', metadata: new Uint8Array(), value: new Uint8Array(),
  }), /VARIANT/);
  assert.throws(() => sqlString(file({
    uri: 'file:///asset',
    offset: null,
    size: null,
    content_type: null,
    checksum: null,
    inline: null,
  })), /FILE/);
});

test('compares exceptional, temporal and compound SQL values', () => {
  assert.equal(compare(Number.NaN, Number.NaN), 0);
  assert.equal(compare(Number.NaN, 5), 1);
  assert.equal(compare(5, Number.NaN), -1);
  assert(compare('\uD800', 'z') > 0);
  assert.equal(compare(decimal('1.20'), decimal('1.2')), 0);
  assert.equal(compare(Infinity, decimal('999999999')), 1);
  assert.equal(compare(decimal('-999999999'), -Infinity), 1);
  assert.throws(
    () => compare(interval(1n, 'interval year'), interval(1n, 'interval day')),
    /not comparable/,
  );
  assert.equal(compare(time(1n), time(2n)), -1);

  assert.equal(compare(date('2024-01-01'), '2024-01-02'), -1);
  assert.equal(compare('2024-01-03', date('2024-01-02')), 1);
  const earlier = timestamp('2024-01-01T00:00:00Z');
  const later = timestamp('2024-01-02T00:00:00Z');
  assert.equal(compare(earlier, later), -1);
  assert.equal(
    compare(binary(new Uint8Array([1])), binary(new Uint8Array([2]))), -1,
  );
  assert.equal(compare(
    { kind: 'list', elements: [1, null] },
    { kind: 'list', elements: [1, 2] },
  ), -1);
  assert.equal(compare(
    { kind: 'struct', fields: { a: 1 } },
    { kind: 'struct', fields: { a: 2 } },
  ), -1);
  assert.throws(() => compare(
    { kind: 'struct', fields: { a: 1 } },
    { kind: 'struct', fields: { b: 1 } },
  ), /not comparable/);
  assert.throws(() => compare(
    { kind: 'variant', metadata: new Uint8Array(), value: new Uint8Array() },
    1,
  ), /VARIANT/);
  assert.throws(() => compare(file({
    uri: 'file:///asset',
    offset: null,
    size: null,
    content_type: null,
    checksum: null,
    inline: null,
  }), 1), /FILE/);
});

test('uses SQL equality and membership semantics for NULL and nested values', () => {
  assert.equal(equal(Number.NaN, Number.NaN), true);
  assert.equal(equal(null, 1), null);
  assert.equal(equal(
    { kind: 'list', elements: [1, 2] },
    { kind: 'list', elements: [1, 2] },
  ), true);
  assert.equal(equal(
    { kind: 'map', entries: [['a', 1]] },
    { kind: 'map', entries: [['a', 1]] },
  ), true);
  assert.equal(truth(null), null);
  assert.throws(() => truth('true'), /Expected a boolean/);

  const retained: unknown[] = [];
  const hashed = prepareMembership(
    ['x', null, 'x'], false, true, undefined, (value) => {
      retained.push(value);
    },
  );
  assert.equal(hashed('x'), true);
  assert.equal(hashed('missing'), null);
  assert.equal(hashed(null), null);
  assert.equal(retained.length, 1);

  const scanned = prepareMembership([1, 2], true, false);
  assert.equal(scanned(1), false);
  assert.equal(scanned(3), true);
  assert.equal(prepareMembership([], false, true)(3), false);
  assert.equal(prepareMembership([], true, false)(3), true);
});
