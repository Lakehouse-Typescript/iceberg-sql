import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  interval,
  makeCalendarInterval,
  microsPerDay,
} from '../../../src/values/interval.ts';
import { orderedStruct } from '../../../src/values/struct-order.ts';
import { setStructFieldOrder } from '../../../src/values/struct-field-order.ts';
import {
  compare,
  equal,
  prepareMembership,
} from '../../../src/values/values-comparison.ts';
import { decimal } from '../../../src/values/values-core.ts';

test('compares surrogate strings and calendar interval components', () => {
  assert.equal(compare('\uD800', '\uFFFD'), -1);

  const month = makeCalendarInterval(1n, 0n, 0n);
  const day = makeCalendarInterval(1n, 1n, 0n);
  const microsecond = makeCalendarInterval(1n, 1n, 1n);
  assert.equal(compare(makeCalendarInterval(0n, 9n, 0n), month), -1);
  assert.equal(compare(month, day), -1);
  assert.equal(compare(day, month), 1);
  assert.equal(compare(day, microsecond), -1);
  assert.equal(compare(microsecond, day), 1);
  assert.equal(compare(microsecond, microsecond), 0);

  assert.equal(
    compare(interval(2n, 'interval month'), month),
    1,
  );
  assert.equal(
    compare(interval(microsPerDay, 'interval day'), month),
    -1,
  );
});

test('compares decimal infinities and compound value shapes', () => {
  const one = decimal('1');
  assert.equal(compare(Number.NEGATIVE_INFINITY, one), -1);
  assert.equal(compare(Number.POSITIVE_INFINITY, one), 1);
  assert.equal(compare(one, Number.NEGATIVE_INFINITY), 1);
  assert.equal(compare(one, Number.POSITIVE_INFINITY), -1);

  assert.equal(compare(
    { kind: 'list', elements: [1] },
    { kind: 'list', elements: [1, 2] },
  ), -1);
  assert.throws(() => compare(
    { kind: 'struct', fields: { left: 1 } },
    { kind: 'struct', fields: { right: 1 } },
  ), { sqlCode: 'INVALID_ARGUMENT' });
  assert.throws(() => compare(
    orderedStruct([['left', 1], ['right', 2]]),
    orderedStruct([['right', 2], ['left', 1]]),
  ), { sqlCode: 'INVALID_ARGUMENT' });
  const missingLeft = { kind: 'struct' as const, fields: { other: 1 } };
  const missingRight = { kind: 'struct' as const, fields: { unrelated: 2 } };
  setStructFieldOrder(missingLeft, ['value']);
  setStructFieldOrder(missingRight, ['value']);
  assert.equal(compare(missingLeft, missingRight), 0);

  assert.equal(equal(
    { kind: 'map', entries: [[1, 'a']] },
    { kind: 'map', entries: [[1, 'a']] },
  ), true);
  assert.equal(equal(
    { kind: 'struct', fields: { value: 1 } },
    { kind: 'struct', fields: { value: 1 } },
  ), true);
  assert.equal(equal(
    { kind: 'list', elements: [1] },
    { kind: 'list', elements: [1] },
  ), true);
});

test('supports membership checks with and without retained candidates', () => {
  const scan = prepareMembership([1, null], false, false);
  assert.equal(scan(1), true);
  assert.equal(scan(2), null);

  const retained: unknown[] = [];
  const hash = prepareMembership([1, 1, 2], true, true, undefined, (value) => {
    retained.push(value);
  });
  assert.deepEqual(retained, ['n1', 'n2']);
  assert.equal(hash(2), false);
  assert.equal(hash(3), true);

  const unretained = prepareMembership([1, 2], false, false);
  assert.equal(unretained(2), true);

  const linearRetained: unknown[] = [];
  const linear = prepareMembership(
    [1, 2], false, false, undefined,
    (value) => linearRetained.push(value),
  );
  assert.equal(linear(2), true);
  assert.deepEqual(linearRetained, [1, 2]);
});
