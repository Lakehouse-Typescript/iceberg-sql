import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  disposeLinkedAbortSignal,
  linkAbortSignal,
} from '../../../src/shared/linked-abort-signal.ts';

test('links active and already-aborted parent signals', () => {
  const parent = new AbortController();
  const linked = linkAbortSignal(parent.signal);
  const reason = new Error('cancel query');

  assert.equal(linked.aborted, false);
  parent.abort(reason);
  assert.equal(linked.aborted, true);
  assert.equal(linked.reason, reason);
  disposeLinkedAbortSignal(linked);

  const stoppedParent = new AbortController();
  stoppedParent.abort(reason);
  const alreadyLinked = linkAbortSignal(stoppedParent.signal);
  assert.equal(alreadyLinked.aborted, true);
  assert.equal(alreadyLinked.reason, reason);
});

test('disposes a live parent listener and accepts unlinked signals', () => {
  const parent = new AbortController();
  const linked = linkAbortSignal(parent.signal);
  disposeLinkedAbortSignal(linked);
  disposeLinkedAbortSignal(linked);
  parent.abort(new Error('too late'));
  assert.equal(linked.aborted, false);

  const standalone = linkAbortSignal();
  assert.equal(standalone.aborted, false);
  disposeLinkedAbortSignal(standalone);
  disposeLinkedAbortSignal();
});
