import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import {
  run,
  transfer,
} from '../../../src/query/join/grouped-count.ts';
import {
  maxGroupedCountMapEntries,
} from '../../../src/query/join/join-policy.ts';
import type {
  GroupedCountInput,
} from '../../../src/query/join/grouped-count.ts';
import type { IcebergColumnBatch } from '../../../src/table-source/source.ts';

function expression(sql: string) {
  const parsed = parseSql(`SELECT ${sql}`);
  if (parsed.type !== 'select') {
    throw new Error('Expected a SELECT statement');
  }
  const result = parsed.columns[0]?.expr;
  if (!result) {
    throw new Error('Missing SQL expression');
  }
  return result;
}

async function* batches(
  ...items: IcebergColumnBatch[]
): AsyncGenerator<IcebergColumnBatch, void, unknown> {
  yield* items;
}

const columns: readonly ScopeColumn[] = [
  { name: 'group_id', type: 'bigint', icebergType: 'long' },
  { name: 'amount', type: 'bigint', icebergType: 'long' },
  { name: 'active', type: 'boolean', icebergType: 'boolean' },
];

function input(
  options: Partial<GroupedCountInput> = {},
): GroupedCountInput {
  return {
    columns,
    key: 0,
    value: 1,
    conditions: [],
    parameters: [],
    ...options,
  };
}

test('counts non-null keys and values across batches', async () => {
  const result = await run(batches(
    {
      rowCount: 3,
      columns: {
        group_id: [1n, 1n, 1n],
        amount: [10n, 20n, null],
        active: [true, true, true],
      },
    },
    {
      rowCount: 3,
      columns: {
        group_id: [2n, 2n, null],
        amount: [30n, null, 99n],
        active: [true, true, true],
      },
    },
  ), input());

  assert(result);
  assert.deepEqual(Array.from(result.keys), [1n, 2n]);
  assert.deepEqual(Array.from(result.counts), [2, 1]);
  const buffers = transfer(result);
  assert.equal(buffers.length, 2);
  assert.equal(buffers[0], result.keys.buffer);
  assert.equal(buffers[1], result.counts.buffer);
  assert.deepEqual(transfer(), []);
});

test('collects nested predicate fields and filters each group count', async () => {
  const result = await run(batches({
    rowCount: 6,
    columns: {
      group_id: [1n, 1n, 1n, 2n, 2n, null],
      amount: [10n, 20n, 30n, 30n, null, 99n],
      active: [true, true, false, true, true, true],
    },
  }), input({ conditions: [expression('amount > 10 AND active')] }));

  assert(result);
  assert.deepEqual(Array.from(result.keys), [1n, 2n]);
  assert.deepEqual(Array.from(result.counts), [1, 1]);
});

test('returns empty typed arrays when no rows qualify', async () => {
  const result = await run(batches({
    rowCount: 2,
    columns: {
      group_id: [null, 1n],
      amount: [10n, null],
      active: [true, true],
    },
  }), input());

  assert(result);
  assert.equal(result.keys.length, 0);
  assert.equal(result.counts.length, 0);
});

test('declines keys that cannot be transferred as numeric groups', async () => {
  const stringColumns: readonly ScopeColumn[] = [
    { name: 'group_id', type: 'string', icebergType: 'string' },
    { name: 'amount', type: 'bigint', icebergType: 'long' },
  ];
  const result = await run(batches({
    rowCount: 1,
    columns: { group_id: ['group'], amount: [1n] },
  }), input({ columns: stringColumns }));

  assert.equal(result, undefined);
  assert.deepEqual(transfer(result), []);
});

test('declines grouped counts when the key map reaches its limit', async () => {
  const rowCount = maxGroupedCountMapEntries + 1;
  const keys = Array.from({ length: rowCount }, (_, index) => BigInt(index));
  const result = await run(batches({
    rowCount,
    columns: {
      group_id: keys,
      amount: keys,
      active: keys.map(() => true),
    },
  }), input());
  assert.equal(result, undefined);
});

test('declines worker counts when distinct keys would wrap to the same long', async () => {
  const result = await run(batches({
    rowCount: 2,
    columns: {
      group_id: [0n, 1n << 64n],
      amount: [1n, 1n],
      active: [true, true],
    },
  }), input());
  assert.equal(result, undefined);
});
