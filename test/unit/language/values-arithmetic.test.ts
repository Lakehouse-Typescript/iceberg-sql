import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  arithmetic, arithmeticCoercion, arithmeticType,
} from '../../../src/values/values-arithmetic.ts';
import { date } from '../../../src/values/values.ts';
import {
  interval, makeCalendarInterval, microsPerDay,
} from '../../../src/values/interval.ts';
import { timestamp } from '../../../src/values/timestamp.ts';

test('infers numeric, interval, and temporal arithmetic types', () => {
  assert.equal(arithmeticCoercion('string', 'string'), 'double');
  assert.equal(arithmeticCoercion('integer', 'string'), 'bigint');
  assert.equal(arithmeticType('/', 'integer', 'integer'), 'double');
  assert.equal(arithmeticType('+', 'date', 'integer'), 'date');
  assert.equal(arithmeticType('-', 'date', 'integer'), 'date');
  assert.equal(arithmeticType('-', 'date', 'date'), 'interval day');
  assert.equal(
    arithmeticType('-', 'timestamp', 'timestamp'), 'interval day to second',
  );
  assert.throws(() => arithmeticType('-', 'timestamp', 'timestamptz'), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Cannot apply - to timestamp and timestamptz',
  });
  assert.equal(arithmeticType('+', 'date', 'interval hour'), 'timestamp');
  assert.equal(arithmeticType('+', 'interval day', 'timestamp'), 'timestamp');
  assert.equal(
    arithmeticType('*', 'interval month', 'integer'), 'interval year to month',
  );
  assert.equal(
    arithmeticType('*', 'integer', 'interval year'), 'interval year to month',
  );
  assert.equal(arithmeticType('+', 'interval day', 'unknown'), 'interval day');
  assert.equal(arithmeticType('+', 'unknown', 'interval day'), 'interval day');
  assert.equal(arithmeticType('+', 'timestamp', 'unknown'), 'timestamp');
  assert.equal(arithmeticType('+', 'integer', 'date'), 'date');
  assert.throws(() => arithmeticType('*', 'date', 'string'), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Cannot apply * to date and string',
  });
});

test('adds and subtracts dates, timestamps, and intervals', () => {
  const day = interval(microsPerDay, 'interval day');
  const month = interval(1n, 'interval month');
  const hour = interval(microsPerDay / 24n, 'interval hour');
  assert.deepEqual(arithmetic('+', date(10), day), date(11));
  assert.deepEqual(arithmetic('-', date(10), day), date(9));
  assert.deepEqual(arithmetic('+', date(10), 2), date(12));
  assert.deepEqual(arithmetic('+', 2, date(10)), date(12));
  assert.deepEqual(
    arithmetic('+', month, date('2020-01-31')), date('2020-02-29'),
  );
  assert.deepEqual(
    arithmetic('-', date(10), date(8)),
    interval(2n * microsPerDay, 'interval day'),
  );

  const timestampValue = timestamp(1_000_000_000n);
  assert.deepEqual(
    arithmetic('+', timestampValue, hour), timestamp(3_601_000_000_000n),
  );
  assert.deepEqual(
    arithmetic('+', hour, timestampValue), timestamp(3_601_000_000_000n),
  );
  assert.deepEqual(
    arithmetic('-', timestamp(2_000_000_000n), timestampValue),
    interval(1_000_000n, 'interval day to second'),
  );
  assert.deepEqual(
    arithmetic('+', day, hour),
    interval(microsPerDay + microsPerDay / 24n, 'interval day to hour'),
  );
});

test('scales intervals and handles invalid temporal combinations', () => {
  const day = interval(microsPerDay, 'interval day');
  assert.deepEqual(
    arithmetic('*', day, 2),
    interval(2n * microsPerDay, 'interval day to second'),
  );
  assert.deepEqual(
    arithmetic('*', 2, day),
    interval(2n * microsPerDay, 'interval day to second'),
  );
  assert.deepEqual(
    arithmetic('/', day, 2),
    interval(microsPerDay / 2n, 'interval day to second'),
  );
  assert.throws(() => arithmetic('+', timestamp(0n), 'x'), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Cannot apply + to timestamp and string',
  });
});

test('covers calendar intervals and explicitly typed arithmetic', () => {
  const calendar = makeCalendarInterval(2n, 3n, 4n);
  assert.equal(
    arithmeticType('*', 'calendar_interval', 'integer'),
    'calendar_interval',
  );
  assert.equal(
    arithmeticType('+', 'interval day', 'calendar_interval'),
    'calendar_interval',
  );
  assert.equal(arithmeticCoercion('string', 'integer'), 'bigint');
  assert.equal(arithmeticType('+', 'boolean', 'map'), 'unknown');
  assert.deepEqual(
    arithmetic('*', calendar, 2),
    makeCalendarInterval(4n, 6n, 8n),
  );
  assert.deepEqual(
    arithmetic('*', 2, calendar),
    makeCalendarInterval(4n, 6n, 8n),
  );
  assert.deepEqual(
    arithmetic('/', calendar, 2),
    makeCalendarInterval(1n, 2n, 2n),
  );
  assert.deepEqual(
    arithmetic('+', calendar, interval(microsPerDay, 'interval day')),
    makeCalendarInterval(2n, 3n, microsPerDay + 4n),
  );
  assert.deepEqual(
    arithmetic('-', calendar, interval(microsPerDay, 'interval day')),
    makeCalendarInterval(2n, 3n, 4n - microsPerDay),
  );
  assert.deepEqual(
    arithmetic('+', date(0), makeCalendarInterval(0n, 0n, 1n)),
    date(0),
  );
  assert.deepEqual(
    arithmetic('+', date(0), makeCalendarInterval(0n, 0n, -1n)),
    date(-1),
  );
  assert.deepEqual(
    arithmetic('+', timestamp(0n), makeCalendarInterval(0n, 0n, -1n)),
    timestamp(-1_000n),
  );
  assert.equal(arithmetic('+', 2, 3, 'integer'), 5);
  assert.equal(arithmetic('+', 2, 3), 5);
  assert.equal(arithmetic('*', 2n, 3n), 6n);
});
