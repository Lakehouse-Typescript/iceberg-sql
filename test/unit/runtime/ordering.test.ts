import assert from 'node:assert/strict';
import { test } from 'node:test';
import { disableCooperativeYields } from '../../../src/runtime/cooperative.ts';
import { sortInterruptibly } from '../../../src/runtime/ordering.ts';

const numericOrder = (left: number, right: number) => left - right;

test('uses native sorting when a signal cannot yield', () => {
  const signal = new AbortController().signal;
  disableCooperativeYields(signal);
  const sorted = sortInterruptibly([3, 1, 2], numericOrder, signal);
  assert.equal(sorted instanceof Promise, false);
  assert.deepEqual(sorted, [1, 2, 3]);
});

test('keeps cooperative sorting for an active signal', async () => {
  const signal = new AbortController().signal;
  const sorted = sortInterruptibly([3, 1, 2], numericOrder, signal);
  assert(sorted instanceof Promise);
  assert.deepEqual(await sorted, [1, 2, 3]);
});
