import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRuntimeChecks } from '../../../scripts/runtime-checks.mjs';

test('runtime checks continue and report every failed check', async () => {
  const calls: string[] = [];
  await assert.rejects(
    runRuntimeChecks([
      {
        name: 'Browsers',
        run: () => runRuntimeChecks([
          {
            name: 'WebKit',
            async run() {
              calls.push('WebKit');
              throw new Error('missing system library');
            },
          },
          {
            name: 'Firefox',
            async run() {
              calls.push('Firefox');
            },
          },
        ]),
      },
      {
        name: 'Workerd',
        async run() {
          calls.push('Workerd');
          throw 'worker failed';
        },
      },
    ]),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Browsers: WebKit: missing system library/);
      assert.match(error.message, /Workerd: worker failed/);
      return true;
    },
  );
  assert.deepEqual(calls, ['WebKit', 'Firefox', 'Workerd']);
});

test('runtime checks resolve when every check passes', async () => {
  const calls: string[] = [];
  await runRuntimeChecks([
    { name: 'Chromium', async run() { calls.push('Chromium'); } },
    { name: 'Workerd', async run() { calls.push('Workerd'); } },
  ]);
  assert.deepEqual(calls, ['Chromium', 'Workerd']);
});

test('runtime checks flatten aggregate failures', async () => {
  await assert.rejects(
    runRuntimeChecks([{
      name: 'Browsers',
      run() {
        throw new AggregateError([
          new Error('missing browser'),
          new AggregateError(['driver failed'], 'browser driver'),
        ]);
      },
    }]),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Browsers: missing browser/);
      assert.match(error.message, /Browsers: driver failed/);
      return true;
    },
  );
});
