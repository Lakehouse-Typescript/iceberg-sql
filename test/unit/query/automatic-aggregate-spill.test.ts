import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  executeAutomaticGroups,
} from '../../../src/query/aggregate/automatic-aggregate-spill.ts';
import { resolveLimits, SqlLimitError } from '../../../src/runtime/limits.ts';
import { executionSignal } from '../../../src/runtime/working-memory.ts';
import type { SqlRow } from '../../../src/values/values.ts';

function signal(diskBytes = 8 * 1024 * 1024) {
  return executionSignal(undefined, {
    ...resolveLimits(undefined), maxWorkingMemoryBytes: 64 * 1024,
    maxAggregateSpillBytes: diskBytes,
  });
}

async function* rows(size: number): AsyncGenerator<SqlRow, void, unknown> {
  for (let pass = 0; pass < 3; pass++) {
    for (let key = size - 1; key >= 0; key--) {
      yield [key, pass];
    }
  }
}

const initial = (row: SqlRow) => ({ row, accumulators: [{ count: 0n }] });
const operations = {
  initial,
  empty: () => ({ row: [], accumulators: [{ count: 0n }] }),
  accumulate(group: ReturnType<typeof initial>) {
    const state = group.accumulators[0];
    assert(state);
    state.count++;
  },
  result(group: ReturnType<typeof initial>): SqlRow {
    return [group.row[0] ?? null, group.accumulators[0]?.count ?? 0n];
  },
};

test('automatic grouping preserves counts across the spill boundary', async () => {
  const result = await Array.fromAsync(executeAutomaticGroups(
    [(row) => row[0] ?? null], operations, rows(1000), signal(),
  ));
  assert.equal(result.length, 1000);
  assert.equal(new Set(result.map(([key]) => key)).size, 1000);
  for (const [, count] of result) {
    assert.equal(count, 3n);
  }
});

test('automatic grouping cleans up after cancellation and disk limits', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'automatic-aggregate-'));
  const tempVariable = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
  const previous = process.env[tempVariable];
  process.env[tempVariable] = directory;
  try {
    const stream = executeAutomaticGroups(
      [(row) => row[0] ?? null], operations, rows(1000), signal(),
    );
    await stream.next();
    assert.equal((await readdir(directory)).length, 1);
    await stream.return();
    assert.deepEqual(await readdir(directory), []);
    await assert.rejects(Array.fromAsync(executeAutomaticGroups(
      [(row) => row[0] ?? null], operations, rows(1000), signal(8192),
    )), (error: unknown) => error instanceof SqlLimitError &&
      error.limitName === 'maxAggregateSpillBytes');
    assert.deepEqual(await readdir(directory), []);
  } finally {
    if (previous === undefined) {
      delete process.env[tempVariable];
    } else {
      process.env[tempVariable] = previous;
    }
    await rm(directory, { recursive: true, force: true });
  }
});
