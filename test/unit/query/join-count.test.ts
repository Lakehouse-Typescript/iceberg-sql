import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import type { Expr } from '../../../src/parser/ast.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import {
  countLeftJoin,
} from '../../../src/query/join/join-count.ts';
import type {
  CountedRow,
  Relation,
  RowBatch,
} from '../../../src/query-plan/plan.ts';
import type { ColumnBatch } from '../../../src/table-source/source.ts';
import type { SqlRow, SqlValue } from '../../../src/values/values.ts';
import { resolveLimits } from '../../../src/runtime/limits.ts';
import { executionSignal } from '../../../src/runtime/working-memory.ts';

function expression(sql: string): Expr {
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

function rowStream(
  rows: readonly SqlRow[] = [],
): AsyncIterable<SqlRow, unknown, unknown> {
  return (async function* () {
    yield* rows;
  })();
}

function relation(
  columns: readonly ScopeColumn[],
  overrides: Partial<Relation> = {},
): Relation {
  return {
    columns,
    plan: { operator: 'Scan' },
    rows: () => rowStream(),
    ...overrides,
  };
}

function columnBatch(columns: readonly (readonly SqlValue[])[]): ColumnBatch {
  return {
    rowCount: columns[0]?.length ?? 0,
    vectors: columns.map((values) => ({
      get: (row) => values[row] ?? null,
    })),
  };
}

async function collect(
  batches: AsyncIterable<RowBatch<CountedRow>, unknown, unknown>,
): Promise<CountedRow[]> {
  const result: CountedRow[] = [];
  for await (const batch of batches) {
    for await (const row of batch) {
      result.push(row);
    }
  }
  return result;
}

const leftColumns: readonly ScopeColumn[] = [
  { name: 'customer_id', type: 'bigint' },
];
const rightColumns: readonly ScopeColumn[] = [
  { name: 'customer_id', type: 'bigint' },
  { name: 'amount', type: 'bigint' },
  { name: 'active', type: 'boolean' },
];

test('counts qualifying right-side column rows for every left key', async () => {
  const left = relation(leftColumns, {
    rows: () => rowStream([[1n], [2n], [3n], [null]]),
  });
  const right = relation(rightColumns, {
    async *columnBatches() {
      yield columnBatch([
        [1n, 1n, 1n, 2n, 2n, null],
        [10n, null, 30n, 40n, 50n, 60n],
        [true, true, false, true, false, true],
      ]);
    },
  });
  const counts = countLeftJoin(
    left,
    right,
    [0, 0],
    [expression('active')],
    [],
  );
  assert(counts);
  assert.equal(counts.leftWidth, 1);
  const result = await counts.count(2);
  assert(result);
  assert.deepEqual(await collect(result), [
    { row: [1n], count: 1n },
    { row: [2n], count: 1n },
    { row: [3n], count: 0n },
    { row: [null], count: 0n },
  ]);
});

test('declines counts without scan columns or safe right-only predicates', () => {
  const left = relation(leftColumns);
  const right = relation(rightColumns, {
    async *columnBatches() {
      yield columnBatch([[1n], [10n], [true]]);
    },
  });
  const readRightBatches = right.columnBatches;
  assert(readRightBatches);
  assert.equal(
    countLeftJoin(
      left, relation(rightColumns, { plan: { operator: 'Join' } }),
      [0, 0], [], [],
    ),
    undefined,
  );
  assert.equal(
    countLeftJoin(left, relation(rightColumns), [0, 0], [], []),
    undefined,
  );
  assert.equal(
    countLeftJoin(
      left,
      relation([
        { name: 'customer_id', type: 'integer' },
        ...rightColumns.slice(1),
      ], { columnBatches: readRightBatches }),
      [0, 0],
      [],
      [],
    ),
    undefined,
  );
  assert.equal(
    countLeftJoin(left, right, [0, 0], [expression('customer_id')], []),
    undefined,
  );
  assert.equal(
    countLeftJoin(left, right, [0, 0], [expression('amount')], []),
    undefined,
  );
});

test('merges worker counts without losing exact wide totals', async () => {
  const left = relation(leftColumns, {
    rows: () => rowStream([[1n], [2n], [3n]]),
  });
  const right = relation(rightColumns, {
    async *columnBatches() {},
  });
  const parts = [
    {
      keys: new BigInt64Array([1n, 2n]),
      counts: new Float64Array([Number.MAX_SAFE_INTEGER, 3]),
    },
    {
      keys: new BigInt64Array([1n]),
      counts: new Float64Array([2]),
    },
    {
      keys: new BigInt64Array([1n]),
      counts: new Float64Array([5]),
    },
  ];
  Reflect.defineProperty(right, 'runColumnPartitions', {
    value: async () => parts,
  });
  const counts = countLeftJoin(left, right, [0, 0], [], []);
  assert(counts);
  const result = await counts.count(2);
  assert(result);
  assert.deepEqual(await collect(result), [
    { row: [1n], count: 9_007_199_254_740_998n },
    { row: [2n], count: 3n },
    { row: [3n], count: 0n },
  ]);
});

test('falls back when a partition does not return grouped counts', async () => {
  const left = relation(leftColumns, {
    rows: () => rowStream([[1n]]),
  });
  const right = relation(rightColumns, {
    async *columnBatches() {},
  });
  Reflect.defineProperty(right, 'runColumnPartitions', {
    value: async () => [undefined],
  });
  const counts = countLeftJoin(left, right, [0, 0], [], []);
  assert(counts);
  assert.equal(await counts.count(2), undefined);
});

test('propagates cancellation while merging worker partitions', async () => {
  const left = relation(leftColumns);
  const right = relation(rightColumns, {
    async *columnBatches() {},
  });
  Reflect.defineProperty(right, 'runColumnPartitions', {
    value: async () => [{
      keys: new BigInt64Array([1n]),
      counts: new Float64Array([1]),
    }],
  });
  const counts = countLeftJoin(left, right, [0, 0], [], []);
  assert(counts);
  const controller = new AbortController();
  controller.abort(new Error('stop count merge'));
  await assert.rejects(counts.count(2, controller.signal), /stop count merge/);
});

test('uses bounded column batches and releases reservations on completion', async () => {
  const left = relation(leftColumns, {
    async *batches() {
      yield [[1n], [2n]];
    },
  });
  const rows: readonly (readonly [bigint, bigint, boolean])[] = Array.from(
    { length: 1_024 },
    () => [1n, 10n, true],
  );
  const right = relation(rightColumns, {
    async *columnBatches() {
      yield columnBatch([
        rows.map(([key]) => key),
        rows.map(([, value]) => value),
        rows.map(([, , active]) => active),
      ]);
    },
  });
  const counts = countLeftJoin(left, right, [0, 0], [expression('active')], []);
  assert(counts);
  const parent = new AbortController();
  const signal = executionSignal(
    parent.signal,
    resolveLimits({ maxWorkingMemoryBytes: 1_000_000 }),
  );
  const result = await counts.count(2, signal);
  assert(result);
  assert.deepEqual(await collect(result), [
    { row: [1n], count: 1_024n },
    { row: [2n], count: 0n },
  ]);

  const missingColumns = relation(rightColumns, {});
  const missingCounts = countLeftJoin(left, missingColumns, [0, 0], [], []);
  assert(missingCounts);
  assert.equal(await missingCounts.count(2, signal), undefined);

  const malformed = relation(rightColumns, {
    async *columnBatches() {
      yield columnBatch([[1n]]);
    },
  });
  const malformedCounts = countLeftJoin(left, malformed, [0, 0], [], []);
  assert(malformedCounts);
  await assert.rejects(
    malformedCounts.count(2, signal),
    /Missing count value vector/,
  );
});
