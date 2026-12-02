import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cooperativeYield,
  cooperativeYieldDue,
  cooperativeYieldInterval,
  cooperativeYieldsDisabled,
  cooperativeYieldsEnabled,
  disableCooperativeYields,
  inheritCooperativeYields,
} from '../../../src/runtime/cooperative.ts';
import { sortInterruptibly } from '../../../src/runtime/ordering.ts';

const numericOrder = (left: number, right: number) => left - right;

test('uses native sorting when a signal cannot yield', async () => {
  const signal = new AbortController().signal;
  const active = new AbortController();
  const disabled = new AbortController();
  const inherited = new AbortController();
  const independent = new AbortController();

  assert.equal(cooperativeYieldsEnabled(undefined), false);
  assert.equal(cooperativeYieldsEnabled(active.signal), true);
  assert.equal(cooperativeYieldDue(undefined, cooperativeYieldInterval), false);
  assert.equal(cooperativeYieldDue(active.signal, 1), false);
  assert.equal(
    cooperativeYieldDue(active.signal, cooperativeYieldInterval), true,
  );

  disableCooperativeYields(disabled.signal);
  inheritCooperativeYields(inherited.signal, disabled.signal);
  inheritCooperativeYields(independent.signal, active.signal);
  inheritCooperativeYields(independent.signal);
  assert.equal(cooperativeYieldsDisabled(disabled.signal), true);
  assert.equal(cooperativeYieldsDisabled(inherited.signal), true);
  assert.equal(cooperativeYieldsDisabled(independent.signal), false);
  assert.equal(
    cooperativeYieldDue(disabled.signal, cooperativeYieldInterval), false,
  );

  disableCooperativeYields(signal);
  const sorted = sortInterruptibly([3, 1, 2], numericOrder, signal);
  assert.equal(sorted instanceof Promise, false);
  assert.deepEqual(sorted, [1, 2, 3]);

  await cooperativeYield();
  await cooperativeYield(disabled.signal);
  await cooperativeYield(active.signal);
});

test('keeps cooperative sorting for an active signal', async () => {
  const signal = new AbortController().signal;
  const sorted = sortInterruptibly([3, 1, 2], numericOrder, signal);
  assert(sorted instanceof Promise);
  assert.deepEqual(await sorted, [1, 2, 3]);

  const before = new AbortController();
  const beforeReason = new Error('Canceled before cooperative work');
  before.abort(beforeReason);
  assert.throws(
    () => cooperativeYieldDue(before.signal, 1),
    (error) => error === beforeReason,
  );
  await assert.rejects(cooperativeYield(before.signal),
    (error) => error === beforeReason);

  const after = new AbortController();
  const afterReason = new Error('Canceled during cooperative work');
  setImmediate(() => after.abort(afterReason));
  await assert.rejects(cooperativeYield(after.signal),
    (error) => error === afterReason);
});
