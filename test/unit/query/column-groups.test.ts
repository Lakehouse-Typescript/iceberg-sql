import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  Evaluate,
  ExpressionContext,
  ScopeColumn,
} from '../../../src/expression/expression.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import type { Expr } from '../../../src/parser/ast.ts';
import {
  estimatedDistinct,
  groupColumnBatches,
  groupExpressionColumnBatches,
  groupingColumnSlots,
} from '../../../src/query/aggregate/column-groups.ts';
import type { SqlColumnBatch } from '../../../src/index.ts';
import type { SqlRow, SqlValue } from '../../../src/values/values.ts';
import { resolveLimits } from '../../../src/runtime/limits.ts';
import {
  executionSignal,
  workingMemory,
} from '../../../src/runtime/working-memory.ts';

interface TestGroup {
  example: SqlRow;
  count: number;
  batchCount?: number;
  batchSum?: number;
  accumulators?: unknown[];
  totals?: (bigint | null)[];
  small?: Float64Array;
  counts?: bigint[];
}

function expression(sql: string): Expr {
  const statement = parseSql(`SELECT ${sql}`);
  if (statement.type !== 'select') {
    throw new Error('Expected a SELECT expression');
  }
  const result = statement.columns[0]?.expr;
  if (!result) {
    throw new Error('Missing selected expression');
  }
  return result;
}

function context(columns: readonly ScopeColumn[]): ExpressionContext {
  return { columns, parameters: [] };
}

function batch(columns: readonly (readonly SqlValue[])[]): SqlColumnBatch {
  return {
    rowCount: columns[0]?.length ?? 0,
    vectors: columns.map((values) => ({
      get: (index) => values[index] ?? null,
    })),
  };
}

async function* batches(
  ...items: SqlColumnBatch[]
): AsyncGenerator<SqlColumnBatch, void, unknown> {
  yield* items;
}

function memoryReservation(limit = 100_000) {
  const signal = executionSignal(
    undefined,
    resolveLimits({ maxWorkingMemoryBytes: limit }),
  );
  if (!signal) {
    throw new Error('Expected a working-memory signal');
  }
  const budget = workingMemory(signal);
  if (!budget) {
    throw new Error('Expected a working-memory budget');
  }
  return { signal, budget, memory: budget.reserve('Aggregate') };
}

function createGroup(example: SqlRow): TestGroup {
  return { example: example.slice(), count: 0 };
}

function addCount(group: TestGroup): void {
  group.count++;
}

const basicColumns: readonly ScopeColumn[] = [
  { name: 'id', type: 'integer' },
  { name: 'label', type: 'string' },
  { name: 'category', type: 'string' },
];

function groupSummary(groups: readonly TestGroup[]) {
  return groups.map(({ example, count }) => [...example, count]);
}

test('finds direct grouping slots and rejects computed or nested keys', () => {
  const id = expression('id');
  const label = expression('label');
  const columnsContext = context(basicColumns);
  assert.deepEqual(groupingColumnSlots([], columnsContext), []);
  assert.deepEqual(groupingColumnSlots([id, label], columnsContext), [0, 1]);
  assert.equal(
    groupingColumnSlots([expression('id + 1')], columnsContext), undefined,
  );

  const computedContext: ExpressionContext = {
    ...columnsContext,
    computed: new Map<Expr, Evaluate>([[id, () => 1]]),
  };
  assert.equal(groupingColumnSlots([id], computedContext), undefined);

  const nestedContext = context([{
    name: 'payload',
    type: 'struct',
    icebergFieldType: {
      type: 'struct',
      fields: [{ name: 'amount', type: 'int' }],
    },
  }]);
  assert.equal(
    groupingColumnSlots([expression('payload.amount')], nestedContext),
    undefined,
  );
});

test('uses declared distinct counts and stable defaults by column type', () => {
  assert.equal(estimatedDistinct({ name: 'label', type: 'string' }), 128);
  assert.equal(estimatedDistinct({ name: 'id', type: 'integer' }), Infinity);
  assert.equal(
    estimatedDistinct({ name: 'id', type: 'integer', distinctValues: 12 }),
    12,
  );
});

test('groups string keys across batches and skips empty batches', async () => {
  const collect = groupColumnBatches(
    [1],
    basicColumns,
    createGroup,
    (group, _vectors, _row) => addCount(group),
  );
  const result = await collect(batches(
    batch([[], []]),
    batch([[10, 11, 12], ['same', 'other', 'same'], ['x', 'y', 'x']]),
    batch([[13], ['other'], ['y']]),
  ));

  assert(result);
  assert.deepEqual(groupSummary(result), [
    [10, 'same', 'x', 2],
    [11, 'other', 'y', 2],
  ]);
});

test('uses pair maps for two keys and preserves source-order examples', async () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'frequent', type: 'integer', distinctValues: 100 },
    { name: 'rare', type: 'string', distinctValues: 2 },
  ];
  const collect = groupColumnBatches(
    [0, 1],
    columns,
    createGroup,
    (group, _vectors, _row) => addCount(group),
  );
  const result = await collect(batches(batch([
    [1, 1, 1, 2], ['a', 'b', 'a', 'a'],
  ])));

  assert(result);
  assert.deepEqual(groupSummary(result), [
    [1, 'a', 2],
    [1, 'b', 1],
    [2, 'a', 1],
  ]);

  const limited = await collect(batches(batch([
    [1, 1, 2], ['a', 'b', 'a'],
  ])), undefined, 2);
  assert.equal(limited, undefined);
});

test('uses composite keys for three columns and supports the alternate pair order', async () => {
  const threeColumns = basicColumns;
  const collectThree = groupColumnBatches(
    [0, 1, 2],
    threeColumns,
    createGroup,
    (group, _vectors, _row) => addCount(group),
  );
  const three = await collectThree(batches(batch([
    [1, 1, 1, 1],
    ['a', 'a', 'a', 'b'],
    [2, 2, 3, 2],
  ])));
  assert(three);
  assert.deepEqual(groupSummary(three), [
    [1, 'a', 2, 2],
    [1, 'a', 3, 1],
    [1, 'b', 2, 1],
  ]);

  const pairColumns: readonly ScopeColumn[] = [
    { name: 'low', type: 'integer', distinctValues: 2 },
    { name: 'high', type: 'integer', distinctValues: 10 },
  ];
  const collectPair = groupColumnBatches(
    [0, 1],
    pairColumns,
    createGroup,
    (group, _vectors, _row) => addCount(group),
  );
  const pair = await collectPair(
    batches(batch([[1, 1, 2], [10, 10, 10]])),
  );
  assert(pair);
  assert.deepEqual(groupSummary(pair), [[1, 10, 2], [2, 10, 1]]);
});

test('uses bound row and ungrouped batch callbacks when available', async () => {
  let rowBindings = 0;
  let rowAdds = 0;
  const grouped = groupColumnBatches(
    [0],
    basicColumns,
    createGroup,
    () => {
      rowAdds++;
    },
    undefined,
    (vectors) => {
      rowBindings++;
      const values = vectors[0];
      return (group, row) => {
        group.count += Number(values?.get(row) ?? 0);
      };
    },
  );
  const groupedResult = await grouped(batches(batch([
    [2, 2, 3], ['a', 'a', 'b'], [10, 10, 20],
  ])));
  assert(groupedResult);
  assert.equal(rowBindings, 1);
  assert.equal(rowAdds, 0);
  assert.deepEqual(groupSummary(groupedResult), [
    [2, 'a', 10, 4],
    [3, 'b', 20, 3],
  ]);

  let batchBindings = 0;
  const ungrouped = groupColumnBatches(
    [],
    basicColumns,
    createGroup,
    addCount,
    (group, rows) => {
      group.batchCount = rows;
    },
    undefined,
    (vectors) => {
      batchBindings++;
      const vector = vectors[0];
      return (group, rows) => {
        group.batchSum = Array.from({ length: rows }, (_, index) =>
          Number(vector?.get(index) ?? 0)
        ).reduce((sum, value) => sum + value, 0);
      };
    },
  );
  const ungroupedResult = await ungrouped(batches(
    batch([[], [], []]),
    batch([[1, 2, 3], ['a', 'b', 'c'], [10, 20, 30]]),
  ));
  assert.equal(batchBindings, 1);
  assert(ungroupedResult);
  assert.deepEqual(ungroupedResult[0], {
    example: [null, null, null],
    count: 0,
    batchCount: 3,
    batchSum: 6,
  });
});

test('uses row callbacks with signals and observes cancellation', async () => {
  let adds = 0;
  const ungrouped = groupColumnBatches(
    [],
    basicColumns,
    createGroup,
    (group) => {
      group.count++;
      adds++;
    },
    undefined,
    undefined,
    () => () => {
      throw new Error('batch shortcut should not run with a signal');
    },
  );
  const result = await ungrouped(
    batches(batch([[1, 2], ['a', 'b'], [3, 4]])),
    new AbortController().signal,
  );
  assert(result);
  assert.equal(adds, 2);

  const controller = new AbortController();
  const aborting = groupColumnBatches(
    [0],
    basicColumns,
    createGroup,
    () => controller.abort(new Error('stop grouped rows')),
  );
  await assert.rejects(
    aborting(
      batches(batch([[1, 1], ['a', 'a'], [2, 2]])),
      controller.signal,
    ),
    /stop grouped rows/,
  );
});

test('yields while grouping large signaled batches', async () => {
  const values = Array.from({ length: 1_024 }, (_, index) => index % 2);
  const collect = groupColumnBatches(
    [0],
    basicColumns,
    createGroup,
    (group) => addCount(group),
  );
  const result = await collect(
    batches(batch([
      values,
      Array.from({ length: values.length }, () => 'x'),
      Array.from({ length: values.length }, () => 1),
    ])),
    new AbortController().signal,
  );
  assert(result);
  assert.deepEqual(groupSummary(result), [
    [0, 'x', 1, 512],
    [1, 'x', 1, 512],
  ]);
});

test('groups expression keys with nested maps and stable examples', async () => {
  const columns = basicColumns;
  const keys: readonly Evaluate[] = [
    (row) => row[0] ?? null,
    (row) => row[1] ?? null,
  ];
  const collect = groupExpressionColumnBatches(
    keys,
    columns,
    createGroup,
    (group) => addCount(group),
    [0, 1],
    ['integer', 'string'],
  );
  const result = await collect(batches(batch([
    [1, 1, 1, 2],
    ['a', 'b', 'a', 'a'],
    ['x', 'x', 'y', 'x'],
  ])));

  assert.deepEqual(groupSummary(result), [
    [1, 'a', null, 2],
    [1, 'b', null, 1],
    [2, 'a', null, 1],
  ]);
});

test('uses all slots by default and creates one group for no expressions', async () => {
  const collect = groupExpressionColumnBatches(
    [],
    basicColumns,
    createGroup,
    (group) => addCount(group),
  );
  const result = await collect(batches(batch([
    [1, 2], ['a', 'b'], [10, 20],
  ])));
  assert.deepEqual(groupSummary(result), [[1, 'a', 10, 2]]);

  const empty = await collect(batches(batch([[], [], []])));
  assert.deepEqual(empty, []);
});

test('groups bigint expressions across integer representations and nulls', async () => {
  const collect = groupExpressionColumnBatches(
    [(row) => row[0] ?? null], basicColumns,
      createGroup, addCount, [0], ['bigint'],
  );
  const result = await collect(batches(batch([[1n, 1, null, 2n, null, 2]])));
  assert.deepEqual(result.map(({ count }) => count), [2, 2, 2]);
});

test('yields and aborts while grouping expression batches', async () => {
  const collect = groupExpressionColumnBatches(
    [(row) => row[0] ?? null],
    basicColumns,
    createGroup,
    (group) => addCount(group),
    [0],
    ['integer'],
  );
  const values = Array.from({ length: 1_024 }, (_, index) => index % 2);
  const result = await collect(
    batches(batch([values, values, values])),
    new AbortController().signal,
  );
  assert.deepEqual(groupSummary(result), [
    [0, null, null, 512],
    [1, null, null, 512],
  ]);

  const controller = new AbortController();
  controller.abort(new Error('stop expression rows'));
  await assert.rejects(
    collect(batches(batch([[1], ['a'], [10]])), controller.signal),
    /stop expression rows/,
  );
});

test('reports missing grouping columns and vectors', async () => {
  assert.throws(
    () => groupColumnBatches(
      [1], basicColumns.slice(0, 1), createGroup, addCount,
    ),
    /Missing grouping column/,
  );
  const collect = groupColumnBatches(
    [0],
    basicColumns,
    createGroup,
    (group) => addCount(group),
  );
  await assert.rejects(
    collect(batches({ rowCount: 1, vectors: [] })),
    /Missing grouping vector/,
  );

  const collectExpressions = groupExpressionColumnBatches(
    [(row) => row[0] ?? null],
    basicColumns,
    createGroup,
    (group) => addCount(group),
    [2],
  );
  await assert.rejects(
    collectExpressions(batches({ rowCount: 1, vectors: [] })),
    /Missing aggregate column vector/,
  );
});

test('accounts for group memory and rejects groups beyond the memory budget', async () => {
  const { signal, budget, memory } = memoryReservation();
  const collect = groupColumnBatches(
    [0],
    basicColumns,
    (example) => ({ ...createGroup(example), accumulators: [{}] }),
    (group) => addCount(group),
  );
  const result = await collect(
    batches(batch([[1, 2], ['a', 'b'], [10, 20]])),
    signal,
    Infinity,
    memory,
  );
  assert(result);
  assert.equal(result.length, 2);
  assert(budget.peakBytes > 0);
  memory.release();

  const pairMemory = memoryReservation();
  const pairColumns: readonly ScopeColumn[] = [
    { name: 'first', type: 'integer', distinctValues: 4 },
    { name: 'second', type: 'integer', distinctValues: 2 },
  ];
  const collectPairs = groupColumnBatches(
    [0, 1], pairColumns, () => ({}), () => {},
  );
  const pairs = await collectPairs(
    batches(batch([[1, 1], [10, 20]])),
    pairMemory.signal,
    Infinity,
    pairMemory.memory,
  );
  assert.equal(pairs?.length, 2);
  assert(pairMemory.budget.peakBytes > 0);
  pairMemory.memory.release();

  const limited = memoryReservation(0);
  const limitedCollect = groupColumnBatches(
    [0],
    basicColumns,
    (example) => ({
      ...createGroup(example),
      totals: [null],
      small: new Float64Array(1),
      counts: [0n],
    }),
    (group) => addCount(group),
  );
  const groupLimit = memoryReservation();
  const limitedSignal = await limitedCollect(
    batches(batch([[1, 2], ['a', 'b'], [10, 20]])),
    groupLimit.signal,
    1,
  );
  assert.equal(limitedSignal, undefined);
  groupLimit.memory.release();

  await assert.rejects(
    limitedCollect(
      batches(batch([[1], ['a'], [10]])),
      limited.signal,
      Infinity,
      limited.memory,
    ),
    { sqlCode: 'LIMIT_EXCEEDED' },
  );
});

test('accounts for expression indexes and empty expression groups', async () => {
  const { signal, budget, memory } = memoryReservation();
  const collect = groupExpressionColumnBatches(
    [(row) => row[0] ?? null, (row) => row[1] ?? null],
    basicColumns,
    (example) => ({ ...createGroup(example), totals: [null] }),
    (group) => addCount(group),
    [0, 1],
    ['integer', 'string'],
  );
  const result = await collect(
    batches(batch([[1, 1, 2], ['a', 'a', 'b'], [10, 20, 30]])),
    signal,
    memory,
  );
  assert.deepEqual(groupSummary(result), [
    [1, 'a', null, 2],
    [2, 'b', null, 1],
  ]);
  assert(budget.peakBytes > 0);
  memory.release();
});
