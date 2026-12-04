import assert from 'node:assert/strict';
import { test } from 'node:test';

function overrideGlobal(name: string, value: unknown): () => void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value,
  });
  return () => {
    if (previous) {
      Object.defineProperty(globalThis, name, previous);
    } else {
      Reflect.deleteProperty(globalThis, name);
    }
  };
}

const restoreImmediate = overrideGlobal('setImmediate', undefined);
const restoreChannel = overrideGlobal('MessageChannel', undefined);
const { cooperativeYield } = await import(
  '../../../src/runtime/cooperative.ts'
);
restoreChannel();
restoreImmediate();

test('falls back to timers without an immediate scheduler or message channel',
  async () => {
    const controller = new AbortController();
    await cooperativeYield(controller.signal);
    assert.equal(controller.signal.aborted, false);
  });
