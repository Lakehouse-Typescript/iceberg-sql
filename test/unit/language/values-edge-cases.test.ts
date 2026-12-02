import assert from 'node:assert/strict';
import { test } from 'node:test';
import { file } from '../../../src/values/values-file.ts';
import { interval } from '../../../src/values/interval.ts';
import { timestamp } from '../../../src/values/timestamp.ts';
import { asDecimal } from '../../../src/values/values-core.ts';
import {
  binary,
  castInteger,
  compare,
  date,
  decimal,
  decimalAtScale,
  equal,
  exactInteger,
  formatDecimal,
  prepareMembership,
  promoteValue,
  roundDecimal,
  signedInteger,
  sqlNumber,
  sqlString,
  time,
  truth,
} from '../../../src/values/values.ts';

test('validates conversions and promotes values to their requested SQL types', () => {
  assert.throws(() => decimal(1n, -1), /Invalid decimal/);
  assert.throws(() => decimal('1e10001'), /Decimal exponent/);
  assert.throws(() => decimalAtScale(decimal('1'), 2, 2), /target precision/);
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

  assert.deepEqual(promoteValue('2024-02-29', 'date'), {
    kind: 'date', day: 19782,
  });
  assert.equal(promoteValue('true', 'boolean'), true);
  assert.equal(promoteValue(null, 'bigint'), null);
  assert.deepEqual(asDecimal(1.25), decimal('1.25'));
});

test('formats supported nested values and rejects opaque text conversions', () => {
  assert.throws(() => time(-1n), /within one day/);
  assert.equal(sqlString(time(0n)), '00:00:00');
  assert.equal(sqlString(time(123456n)), '00:00:00.123456');
  assert.equal(sqlString(binary(new Uint8Array([65, 66]))), 'AB');
  assert.match(sqlString({
    kind: 'struct', fields: { item: { kind: 'list', elements: [1, null] } },
  }), /\[1, null\]/);
  assert.equal(sqlString({
    kind: 'map', entries: [['key', interval(2n, 'interval day')]],
  }).includes('key ->'), true);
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
