import assert from 'node:assert/strict';
import { test } from 'node:test';
import { concatCall, scalarCall } from '../../../src/expression/scalar.ts';
import type { ScalarCall } from '../../../src/expression/scalar-signature.ts';
import type { SqlType, SqlValue } from '../../../src/values/values.ts';
import { date, decimal } from '../../../src/values/values.ts';
import { interval } from '../../../src/values/interval.ts';
import { timestamp } from '../../../src/values/timestamp.ts';

function call(name: string, types: readonly SqlType[]): ScalarCall {
  const result = scalarCall(name, types);
  if (!result) {
    throw new Error(`No scalar implementation for ${name}`);
  }
  return result;
}

test('trims configurable Unicode characters and validates collection calls', () => {
  assert.equal(call('trim', ['string', 'string']).evaluate(['😀x😀', '😀']), 'x');
  assert.equal(call('ltrim', ['string']).evaluate(['  left  ']), 'left  ');
  assert.equal(call('rtrim', ['string']).evaluate(['  right  ']), '  right');
  assert.equal(call('btrim', ['string']).evaluate(['  both  ']), 'both');
  assert.equal(
    call('trim', ['string', 'string']).evaluate(['xyyx', 'xy']),
    '',
  );
  assert.throws(() => call('trim', ['integer']), {
    sqlCode: 'INVALID_ARGUMENT',
  });

  const items: SqlValue = { kind: 'list', elements: [1, null, 'three'] };
  const arrayLength = call('array_length', ['list', 'integer']);
  assert.equal(arrayLength.evaluate([items, 1]), 3);
  assert.equal(arrayLength.evaluate([items, 2]), null);
  assert.equal(arrayLength.evaluate([
    { kind: 'list', elements: [] }, 1,
  ]), null);
  assert.throws(() => arrayLength.evaluate([items]), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.equal(call('cardinality', ['list']).evaluate([items]), 3);
  assert.equal(call('cardinality', ['map']).evaluate([{
    kind: 'map', entries: [['a', 1], ['b', null]],
  }]), 2);
  assert.deepEqual(
    call('concat', ['list', 'list']).evaluate([
      { kind: 'list', elements: [1] },
      { kind: 'list', elements: [2, 3] },
    ]),
    { kind: 'list', elements: [1, 2, 3] },
  );
  assert.throws(() => concatCall(['list', 'string']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => call('concat', ['list']).evaluate(['not a list']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
});

test('truncates timestamps across fixed units, calendar units, dates, and aliases', () => {
  const value = timestamp('2024-05-15T13:14:15.123456789Z');
  const trunc = (format: string, type: SqlType = 'timestamptz') =>
    call('date_trunc', ['string', type]).evaluate([format, value]);
  assert.deepEqual(
    trunc('microsecond'), timestamp('2024-05-15T13:14:15.123456Z'),
  );
  assert.deepEqual(trunc('hour'), timestamp('2024-05-15T13:00:00Z'));
  assert.deepEqual(trunc('dd'), timestamp('2024-05-15T00:00:00Z'));
  assert.deepEqual(trunc('week'), timestamp('2024-05-13T00:00:00Z'));
  assert.deepEqual(trunc('month'), timestamp('2024-05-01T00:00:00Z'));
  assert.deepEqual(trunc('quarter'), timestamp('2024-04-01T00:00:00Z'));
  assert.deepEqual(trunc('yyyy'), timestamp('2024-01-01T00:00:00Z'));
  assert.equal(trunc('not-a-unit'), null);

  assert.deepEqual(
    call('date_trunc', ['string', 'date']).evaluate([
      'month', date('2024-05-15'),
    ]),
    timestamp('2024-05-01T00:00:00'),
  );
  assert.deepEqual(
    call('date_trunc', ['string', 'string']).evaluate([
      'day', '2024-05-15',
    ]),
    timestamp('2024-05-15T00:00:00'),
  );
  assert.throws(() => call('date_trunc', ['integer', 'timestamp']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
});

test('rounds numeric values by result type and handles intervals and epoch microseconds', () => {
  assert.equal(call('round', ['integer']).evaluate([1.5]), 2);
  assert.equal(call('round', ['bigint']).evaluate([-1.5]), -2);
  assert.equal(call('round', ['bigint']).evaluate([1n]), 1n);
  assert.deepEqual(
    call('round', ['decimal']).evaluate([decimal('1.235')]), decimal('1'),
  );
  assert.equal(
    call('round', ['double']).evaluate([Number.POSITIVE_INFINITY]), Infinity,
  );
  assert.deepEqual(call('abs', ['interval day']).evaluate([
    interval(-5n, 'interval day'),
  ]), interval(5n, 'interval day'));
  assert.equal(call('abs', ['bigint']).evaluate([-5n]), 5n);
  assert.equal(call('abs', ['integer']).evaluate([-5]), 5);
  assert.throws(() => call('abs', ['string']), {
    sqlCode: 'INVALID_ARGUMENT',
  });

  const unixMicros = call('unix_micros', ['timestamptz']);
  assert.equal(unixMicros.evaluate([
    timestamp('1969-12-31T23:59:59.999999999Z'),
  ]), -1n);
  assert.equal(unixMicros.evaluate([
    timestamp('1970-01-01T00:00:00.000001Z'),
  ]), 1n);
});

test('concatenates lists and applies scalar coercion, NULL, and length checks', () => {
  assert.equal(
    concatCall(['double', 'double'], 7, [true, false]).evaluate([1.25, 2.5]),
    '1.252.5',
  );
  assert.equal(
    concatCall(['double'], 10, [true]).evaluate([1.0]),
    '1.0',
  );
  assert.equal(concatCall(['string', 'string']).evaluate(['a', null]), null);
  assert.throws(() => concatCall(['struct']), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(
    () => concatCall(['string', 'string'], 2).evaluate(['a', 'bc']),
    {
      sqlCode: 'LIMIT_EXCEEDED',
    },
  );
});
