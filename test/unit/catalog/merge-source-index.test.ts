import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSqlMergeSourceIndex } from
  '../../../src/iceberg/write/merge-source-index.ts';
import type { MergeSourceRow } from
  '../../../src/iceberg/write/merge-source-index.ts';
import { resolveLimits } from '../../../src/runtime/limits.ts';
import { executionSignal, workingMemory } from
  '../../../src/runtime/working-memory.ts';

function entry(id: number, matchable = true): MergeSourceRow {
  return {
    row: { id, text: 'x'.repeat(256), bytes: new Uint8Array([1, 2]) },
    values: [BigInt(id)],
    matched: false,
    matchable,
  };
}

test('spills merge rows and preserves keys and match state', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'merge-index-test-'));
  const tempVariable = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
  const previous = process.env[tempVariable];
  process.env[tempVariable] = directory;
  const signal = executionSignal(undefined, resolveLimits({
    maxWorkingMemoryBytes: 64 * 1024,
  }));
  const budget = workingMemory(signal);
  assert(budget);
  const source = await createSqlMergeSourceIndex(signal);
  try {
    source.add('\ud800', entry(0));
    source.add(1n, entry(1));
    for (let i = 2; i < 100; i++) {
      source.add(i, entry(i));
    }
    source.add('\ud800', entry(100));
    source.add(null, entry(101));
    source.add(Symbol(), entry(102, false));
    const a = Symbol('same');
    const b = Symbol('same');
    source.add(a, entry(103));
    source.add(b, entry(104));
    source.finishInput?.();
    assert.equal(readdirSync(directory).length, 1);
    assert.equal(source.size, 104);
    assert.deepEqual(source.get('\ud800')?.map(({ row }) => row.id), [0, 100]);
    assert.deepEqual(source.get(1n)?.[0]?.values, [1n]);
    assert.equal(source.get(1), undefined);
    assert.equal(source.get(Symbol('same')), undefined);
    assert.equal(source.get(a)?.[0]?.row.id, 103);
    assert.equal(source.get(b)?.[0]?.row.id, 104);
    const first = source.get('\ud800')?.[0];
    assert(first);
    first.matched = true;
    first.patchKeys = ['text'];
    const restored = source.get('\ud800')?.[0];
    assert(restored);
    assert.equal(restored.matched, true);
    assert.deepEqual(restored.patchKeys, ['text']);
    restored.matched = false;
    assert.equal(source.get('\ud800')?.[0]?.matched, false);
    assert.equal(Array.from(source.rows()).length, 105);
    assert.equal(Array.from(source.representatives()).length, 103);
    assert.ok(budget.peakBytes <= 64 * 1024);
  } finally {
    source.close();
    assert.equal(budget.availableBytes, 64 * 1024);
    assert.deepEqual(readdirSync(directory), []);
    if (previous === undefined) {
      delete process.env[tempVariable];
    }
    else {
      process.env[tempVariable] = previous;
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('keeps the memory limit when SQLite is unavailable', () => {
  const module = new URL(
    '../../../src/iceberg/write/merge-source-index.ts', import.meta.url,
  ).href;
  const limits = new URL(
    '../../../src/runtime/limits.ts', import.meta.url,
  ).href;
  const memory = new URL(
    '../../../src/runtime/working-memory.ts', import.meta.url,
  ).href;
  const script = `
    import assert from 'node:assert/strict';
    import { createSqlMergeSourceIndex } from '${module}';
    import { resolveLimits } from '${limits}';
    import { executionSignal, workingMemory } from '${memory}';
    const signal = executionSignal(undefined, resolveLimits({
      maxWorkingMemoryBytes: 32768,
    }));
    const source = await createSqlMergeSourceIndex(signal);
    try {
      assert.throws(() => {
        for (let i = 0; i < 100; i++) {
          source.add(i, { row: { text: 'x'.repeat(1024) }, values: [i],
            matched: false, matchable: true });
        }
      }, { name: 'SqlLimitError' });
    } finally { source.close(); }
    assert.equal(workingMemory(signal).availableBytes, 32768);
  `;
  execFileSync(process.execPath, [
    '--no-experimental-sqlite', '--experimental-strip-types',
    '--input-type=module', '--eval', script,
  ], { stdio: 'pipe' });
});

test('streams duplicate source keys within the memory budget', async () => {
  const signal = executionSignal(undefined, resolveLimits({
    maxWorkingMemoryBytes: 8 * 1024,
  }));
  const budget = workingMemory(signal);
  assert(budget);
  const source = await createSqlMergeSourceIndex(signal);
  const matches = source.matches;
  assert(matches);
  try {
    for (let id = 0; id < 5_000; id++) {
      source.add('same', entry(id));
    }
    source.finishInput?.();
    let count = 0;
    for (const row of matches('same')) {
      row.matched = true;
      count += 1;
    }
    assert.equal(count, 5_000);
    for (const row of matches('same')) {
      assert.equal(row.matched, true);
      break;
    }
    assert.deepEqual([...matches('missing')], []);
    assert.ok(budget.peakBytes <= 8 * 1024);
  } finally {
    source.close();
    assert.equal(budget.availableBytes, 8 * 1024);
  }
});

test('releases source memory when cancelled', async () => {
  const controller = new AbortController();
  const signal = executionSignal(controller.signal, resolveLimits({
    maxWorkingMemoryBytes: 64 * 1024,
  }));
  const budget = workingMemory(signal);
  assert(budget);
  const source = await createSqlMergeSourceIndex(signal);
  try {
    source.add(1, entry(1));
    controller.abort();
    assert.throws(() => source.get(1), { name: 'AbortError' });
    assert.throws(() => source.add(2, entry(2)), { name: 'AbortError' });
  } finally {
    source.close();
  }
  assert.equal(budget.availableBytes, 64 * 1024);
});

test('spilled keys retain exact matches on collisions', async () => {
  const { createDiskMergeSourceIndex } = await import(
    'spark-typescript/execution/spill'
  );
  const controller = new AbortController();
  const limit = 128 * 1024 * 1024;
  const signal = executionSignal(controller.signal, resolveLimits({
    maxWorkingMemoryBytes: limit,
  }));
  const budget = workingMemory(signal);
  assert(budget);
  const source = createDiskMergeSourceIndex(budget, signal);
  assert(source?.matches);
  const matches = source.matches;
  try {
    const keys = [
      0n, -1n, 1n << 24n, (1n << 63n) - 1n, -(1n << 63n),
      0, -1, Number.MAX_SAFE_INTEGER, 0.5, '1', null, true,
    ];
    for (const [i, key] of keys.entries()) {
      source.add(key, entry(i));
    }
    source.add(0n, entry(100));
    source.add(31n, entry(101, false));
    source.finishInput?.();
    assert.ok(budget.peakBytes >= 2 * 1024 * 1024);
    assert.ok(budget.peakBytes < 3 * 1024 * 1024);
    for (const [i, key] of keys.entries()) {
      const ids = i === 0 ? [0, 100] : [i];
      assert.deepEqual(source.get(key)?.map(item => item.row.id), ids);
      assert.deepEqual(Array.from(matches(key), item => item.row.id), ids);
    }
    for (const key of [31n, 31, 2n << 24n, 2 ** 24, -10n]) {
      assert.equal(source.get(key), undefined);
      assert.deepEqual([...source.matches(key)], []);
    }
    controller.abort();
    assert.throws(() => [...matches(31n)], { name: 'AbortError' });
  } finally {
    source.close();
    assert.equal(budget.availableBytes, limit);
  }
});
