import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  ExpressionContext,
  ScopeColumn,
  SubqueryExpression,
} from '../../../src/expression/expression.ts';
import type {
  Expr,
  ExprCall,
  SelectFromStatement,
} from '../../../src/parser/ast.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import {
  aggregateExecutor,
  leftJoinCountSlots,
} from '../../../src/query/select/select-aggregate.ts';
import { selectRelation } from '../../../src/query/select/select.ts';
import {
  prepareColumnAggregation,
} from '../../../src/query/aggregate/column-aggregate.ts';
import {
  puffinDistinctAggregateRow,
} from '../../../src/query/select/select-runtime-distinct.ts';
import {
  prepareSelect,
  selectStages,
} from '../../../src/query/select/select-planner.ts';
import type {
  CountedRow,
  FactorizedAggregateGroup,
  Relation,
  RowBatch,
} from '../../../src/query-plan/plan.ts';
import type {
  SqlColumnBatch, ColumnVector,
} from '../../../src/table-source/source.ts';
import { executionSignal } from '../../../src/runtime/working-memory.ts';
import { resolveLimits } from '../../../src/runtime/limits.ts';
import type { SqlRow, SqlValue } from '../../../src/values/values.ts';
import { decimal } from '../../../src/values/values.ts';
import { loadPartitionProgram } from '../../helpers/fixture-values.ts';

function statement(sql: string): SelectFromStatement {
  const parsed = parseSql(sql);
  if (parsed.type !== 'select') {
    throw new Error('Expected a SELECT statement');
  }
  return parsed;
}

function expression(sql: string): Expr {
  const result = statement(`SELECT ${sql}`).columns[0]?.expr;
  if (!result) {
    throw new Error('Missing SQL expression');
  }
  return result;
}

function call(sql: string): ExprCall {
  const result = expression(sql);
  if (result.type !== 'call') {
    throw new Error('Expected an aggregate call');
  }
  return result;
}

function rawCall(
  name: string,
  args: Expr[],
  options: Partial<ExprCall> = {},
): ExprCall {
  return { type: 'call', function: { name }, args, ...options };
}

function context(columns: readonly ScopeColumn[]): ExpressionContext {
  return { columns, parameters: [] };
}

function rowStream(
  rows: readonly SqlRow[] = [],
): AsyncIterable<SqlRow, unknown, unknown> {
  return (async function* (): AsyncGenerator<SqlRow, void, unknown> {
    yield* rows;
  })();
}

function factorizedGroupStream(): AsyncIterable<
  FactorizedAggregateGroup,
  unknown,
  unknown
> {
  return (async function* () {
    yield { row: [1, 10], rowCount: 1n, distinctCount: 1n };
  })();
}

async function* countedBatches(
  ...batches: CountedRow[][]
): AsyncGenerator<RowBatch<CountedRow>, void, unknown> {
  yield* batches;
}

async function* rowBatches(
  ...batches: SqlRow[][]
): AsyncGenerator<RowBatch<SqlRow>, void, unknown> {
  yield* batches;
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

function prepare(
  sql: string,
  source: Relation,
  residual: readonly Expr[] = [],
  subqueries: ReadonlyMap<Expr, SubqueryExpression> =
    new Map<Expr, SubqueryExpression>(),
  wholeWherePushed?: true,
) {
  const selected = prepareSelect(
    statement(sql),
    source,
    residual,
    [],
    subqueries,
    100_000,
  );
  const stages = selectStages(selected, {
    source, residual, wholeWherePushed,
  });
  return {
    selected,
    stages,
    execute: aggregateExecutor(selected, stages),
  };
}

test('provides empty aggregate rows for aggregate grouping modes', () => {
  const source = relation([
    { name: 'a', qualifier: 't', type: 'integer' },
  ], { plan: { operator: 'Values' } });
  const options = { source, residual: [] };
  const aggregate = selectRelation(
    statement('SELECT COUNT(*)'), options, [], new Map(), true, 100_000,
  );
  assert.deepEqual(aggregate.emptyAggregate?.(), [0n]);

  const withEmptySet = selectRelation(
    statement(
      'SELECT a, COUNT(*) FROM t GROUP BY GROUPING SETS ((a), ())',
    ),
    options,
    [],
    new Map(),
    true,
    100_000,
  );
  assert.deepEqual(withEmptySet.emptyAggregate?.([7]), [null, 0n]);
  assert.deepEqual(withEmptySet.emptyAggregate?.(), [null, 0n]);

  const hiddenGroupingKey = selectRelation(
    statement(
      'SELECT COUNT(*) FROM t GROUP BY GROUPING SETS ((a), ())',
    ),
    options,
    [],
    new Map(),
    true,
    100_000,
  );
  assert.deepEqual(hiddenGroupingKey.emptyAggregate?.([7]), [0n]);

  const withoutEmptySet = selectRelation(
    statement('SELECT a, COUNT(*) FROM t GROUP BY GROUPING SETS ((a))'),
    options,
    [],
    new Map(),
    true,
    100_000,
  );
  assert.equal(withoutEmptySet.emptyAggregate, undefined);
});

test('preserves scan metadata on projected columns', () => {
  const source = relation([{
    name: 'id',
    qualifier: 't',
    type: 'integer',
    nullable: false,
    hasWriteDefault: true,
    distinctValues: 4,
    icebergType: 'int',
  }]);
  const { selected } = prepare('SELECT * FROM t', source);
  assert.deepEqual(selected.columns, [{
    name: 'id',
    type: 'integer',
    nullable: false,
    hasWriteDefault: true,
    distinctValues: 4,
    icebergType: 'int',
  }]);
});

function columnBatch(
  columns: readonly (readonly SqlValue[])[],
  coefficients: ReadonlyMap<number, readonly (bigint | null)[]> = new Map(),
): SqlColumnBatch {
  const vectors: ColumnVector[] = columns.map((values, column) => {
    const exact = coefficients.get(column);
    return {
      get: (row) => values[row] ?? null,
      ...(exact && {
        decimalCoefficient: (row: number) => exact[row] ?? null,
      }),
    };
  });
  return {
    rowCount: columns[0]?.length ?? 0,
    vectors,
  };
}

const joinColumns: readonly ScopeColumn[] = [
  { name: 'left_id', type: 'integer', nullable: false },
  { name: 'right_id', type: 'integer', joinInputNullable: false },
  { name: 'other_id', type: 'integer', joinInputNullable: false },
  { name: 'nullable_id', type: 'integer', joinInputNullable: true },
  {
    name: 'payload',
    type: 'struct',
    icebergFieldType: {
      type: 'struct',
      fields: [{ name: 'amount', type: 'int' }],
    },
  },
];

test('selects eligible left-join count slots and deduplicates repeated calls', () => {
  const result = leftJoinCountSlots(
    [call('count(*)'), call('count(*)'), call('count(right_id)')],
    [expression('left_id')],
    context(joinColumns),
    1,
  );
  assert.deepEqual(result, {
    column: 1,
    outputs: ['rows', 'matches'],
    groupSlots: [0],
  });

  assert.deepEqual(
    leftJoinCountSlots(
      [call('count(right_id)')],
      [],
      context(joinColumns),
      1,
    ),
    { column: 1, outputs: ['matches'], groupSlots: [] },
  );

  assert.deepEqual(
    leftJoinCountSlots(
      [call('count(*)'), call('count(right_id)')],
      [],
      context([
        { name: 'left_id', type: 'integer' },
        { name: 'right_id', type: 'integer', nullable: false },
      ]),
      1,
    ),
    { column: 1, outputs: ['rows', 'matches'], groupSlots: [] },
  );
});

test('rejects unsupported left-join count calls, columns, and grouping keys', () => {
  const expressionContext = context(joinColumns);
  const star = call('count(*)');
  const rightCount = call('count(right_id)');
  const valid: ExprCall[] = [star, rightCount];
  const key = expression('left_id');

  assert.equal(
    leftJoinCountSlots([call('sum(right_id)')], [], expressionContext, 1),
    undefined,
  );
  assert.equal(
    leftJoinCountSlots([rawCall('count', [])], [], expressionContext, 1),
    undefined,
  );
  assert.equal(
    leftJoinCountSlots([
      rawCall('count', [expression('right_id'), expression('left_id')]),
    ], [], expressionContext, 1),
    undefined,
  );
  assert.equal(
    leftJoinCountSlots([call('count(1)')], [], expressionContext, 1),
    undefined,
  );
  assert.equal(
    leftJoinCountSlots(
      [call('count(DISTINCT right_id)')], [], expressionContext, 1,
    ),
    undefined,
  );
  assert.equal(
    leftJoinCountSlots(
      [call('count(right_id) FILTER (WHERE right_id > 0)')],
      [],
      expressionContext,
      1,
    ),
    undefined,
  );
  assert.equal(
    leftJoinCountSlots([call('count(*)')], [], expressionContext, 1),
    undefined,
  );
  assert.equal(
    leftJoinCountSlots(
      [rawCall('count', [{ type: 'ref', name: '*', table: { name: 't' } }])],
      [],
      expressionContext,
      1,
    ),
    undefined,
  );
  assert.equal(
    leftJoinCountSlots(
      [rightCount, call('count(other_id)')],
      [],
      expressionContext,
      1,
    ),
    undefined,
  );
  assert.equal(
    leftJoinCountSlots(
      [call('count(left_id)')],
      [],
      expressionContext,
      1,
    ),
    undefined,
  );
  assert.equal(
    leftJoinCountSlots(
      valid,
      [key],
      context([
        ...joinColumns.slice(0, 1),
        {
          name: 'right_id',
          type: 'integer',
          nullable: true,
          joinInputNullable: true,
        },
        ...joinColumns.slice(2),
      ]),
      1,
    ),
    undefined,
  );
  assert.equal(
    leftJoinCountSlots(
      [rightCount],
      [expression('right_id')],
      expressionContext,
      1,
    ),
    undefined,
  );
  assert.equal(
    leftJoinCountSlots(
      [rightCount],
      [expression('left_id + 1')],
      expressionContext,
      1,
    ),
    undefined,
  );
  assert.equal(
    leftJoinCountSlots(
      [call('count(payload.amount)')],
      [],
      expressionContext,
      1,
    ),
    undefined,
  );
});

test('merges counted left-join batches with unmatched rows and composite groups', async () => {
  const source = relation(joinColumns.slice(0, 2), {
    leftJoinCounts: {
      leftWidth: 1,
      async count(column) {
        assert.equal(column, 1);
        return countedBatches(
          [
            { row: [1, 10], count: 2n },
            { row: [1, null], count: 0n },
            { row: [2, 20], count: 3n },
          ],
          [{ row: [1, 11], count: 1n }],
        );
      },
    },
  });
  const prepared = prepare(
    'SELECT left_id, COUNT(*), COUNT(right_id) FROM t GROUP BY left_id',
    source,
  );
  assert(prepared.execute);
  assert.deepEqual(
    await Array.fromAsync(prepared.execute(rowStream())),
    [[1, 10, 4n, 3n], [2, 20, 3n, 3n]],
  );

  const compositeSource = relation(joinColumns.slice(0, 3), {
    leftJoinCounts: {
      leftWidth: 2,
      async count() {
        return countedBatches([
          { row: [1, 2, 10], count: 2n },
          { row: [1, 3, 11], count: 1n },
          { row: [1, 2, 12], count: 4n },
          { row: [1, null, 13], count: 2n },
        ]);
      },
    },
  });
  const composite = prepare(
    'SELECT left_id, right_id, COUNT(other_id) ' +
      'FROM t GROUP BY left_id, right_id',
    compositeSource,
  );
  assert(composite.execute);
  const memorySignal = executionSignal(
    undefined,
    resolveLimits({ maxWorkingMemoryBytes: 4096 }),
  );
  assert.deepEqual(
    await Array.fromAsync(composite.execute(rowStream(), memorySignal)),
    [[1, 2, 10, 6n], [1, 3, 11, 1n], [1, null, 13, 2n]],
  );

  const nullableLeft = relation([
    { name: 'left_id', type: 'integer', nullable: true },
    { name: 'right_id', type: 'integer', joinInputNullable: false },
  ], {
    leftJoinCounts: {
      leftWidth: 1,
      async count() {
        return countedBatches([{ row: [null, 10], count: 1n }]);
      },
    },
  });
  const nullableKey = prepare(
    'SELECT left_id, COUNT(*), COUNT(right_id) ' +
      'FROM t GROUP BY left_id',
    nullableLeft,
  );
  assert(nullableKey.execute);
  assert.deepEqual(
    await Array.fromAsync(nullableKey.execute(rowStream())),
    [[null, 10, 1n, 1n]],
  );
});

test('emits the empty ungrouped left-join count and checks cancellation', async () => {
  const source = relation(joinColumns.slice(0, 2), {
    leftJoinCounts: {
      leftWidth: 1,
      async count() {
        return countedBatches();
      },
    },
  });
  const prepared = prepare(
    'SELECT COUNT(*), COUNT(right_id) FROM t',
    source,
  );
  assert(prepared.execute);
  const signal = executionSignal(
    undefined,
    resolveLimits({ maxWorkingMemoryBytes: 1024 }),
  );
  assert.deepEqual(
    await Array.fromAsync(prepared.execute(rowStream(), signal)),
    [[null, null, 0n, 0n]],
  );

  const controller = new AbortController();
  controller.abort(new Error('stop counted merge'));
  await assert.rejects(
    Array.fromAsync(prepared.execute(rowStream(), controller.signal)),
    /stop counted merge/,
  );

  const countedSource = relation(joinColumns.slice(0, 2), {
    leftJoinCounts: {
      leftWidth: 1,
      async count() {
        return countedBatches([{ row: [1, 10], count: 1n }]);
      },
    },
  });
  const counted = prepare(
    'SELECT left_id, COUNT(*), COUNT(right_id) FROM t GROUP BY left_id',
    countedSource,
  );
  assert(counted.execute);
  const duringBatch = new AbortController();
  duringBatch.abort(new Error('stop counted row'));
  await assert.rejects(
    Array.fromAsync(counted.execute(rowStream(), duringBatch.signal)),
    /stop counted row/,
  );
});

test('falls back to row aggregation when a left-join count is unavailable', async () => {
  const source = relation(joinColumns.slice(0, 2), {
    leftJoinCounts: {
      leftWidth: 1,
      async count() {
        return undefined;
      },
    },
  });
  const prepared = prepare(
    'SELECT left_id, COUNT(*), COUNT(right_id) FROM t GROUP BY left_id',
    source,
  );
  assert(prepared.execute);
  const signal = executionSignal(
    undefined,
    resolveLimits({ maxWorkingMemoryBytes: 4096 }),
  );
  assert.deepEqual(
    await Array.fromAsync(prepared.execute(rowStream([
      [1, 10], [1, null], [2, 20],
    ]), signal)),
    [[1, 10, 2n, 1n], [2, 20, 1n, 1n]],
  );
});

test('executes factorized group counts and weighted distinct counts', async () => {
  const columns = joinColumns.slice(0, 2);
  let groupSlots: readonly number[] | undefined;
  let distinctSlot: number | undefined;
  const grouped = relation(columns, {
    factorizedAggregateGroups(slots, slot) {
      groupSlots = slots;
      distinctSlot = slot;
      return (async function* () {
        yield { row: [1, 10], rowCount: 5n, distinctCount: 2n };
      })();
    },
  });
  const groupedPlan = prepare(
    'SELECT left_id, COUNT(*), COUNT(DISTINCT right_id) ' +
      'FROM t GROUP BY left_id',
    grouped,
  );
  assert(groupedPlan.execute);
  assert.deepEqual(
    await Array.fromAsync(groupedPlan.execute(rowStream())),
    [[1, 10, 5n, 2n]],
  );
  assert.deepEqual(groupSlots, [0]);
  assert.equal(distinctSlot, 1);

  const weighted = relation(columns, {
    factorizedAggregateRows(slots, slot) {
      groupSlots = slots;
      distinctSlot = slot;
      return rowStream([[1, 10, 3n], [1, 11, 2n]]);
    },
  });
  const weightedPlan = prepare(
    'SELECT left_id, COUNT(*), COUNT(DISTINCT right_id) ' +
      'FROM t GROUP BY left_id',
    weighted,
  );
  assert(weightedPlan.execute);
  assert.deepEqual(
    await Array.fromAsync(weightedPlan.execute(rowStream())),
    [[1, 10, 5n, 2n]],
  );
  assert.deepEqual(groupSlots, [0]);
  assert.equal(distinctSlot, 1);

  const filteredWeightedPlan = prepare(
    'SELECT left_id, COUNT(*), COUNT(DISTINCT right_id) ' +
      'FROM t WHERE left_id > 0 GROUP BY left_id',
    weighted,
    [],
    new Map(),
    true,
  );
  assert(filteredWeightedPlan.execute);
  assert.deepEqual(
    await Array.fromAsync(filteredWeightedPlan.execute(rowStream())),
    [[1, 10, 5n, 2n]],
  );
});

test('rejects factorized grouping with unsupported selection features', () => {
  const columns = joinColumns.slice(0, 2);
  const source = relation(columns, {
    factorizedAggregateGroups: () => factorizedGroupStream(),
  });
  const valid = prepare(
    'SELECT left_id, COUNT(*), COUNT(DISTINCT right_id) ' +
      'FROM t GROUP BY left_id',
    source,
  );
  assert(valid.selected.aggregation);

  const having = prepare(
    'SELECT left_id, COUNT(*), COUNT(DISTINCT right_id) ' +
      'FROM t GROUP BY left_id HAVING left_id > 0',
    source,
  );
  assert(having.selected.aggregation);
  assert(having.selected.statement.having);

  const distinct = prepare(
    'SELECT DISTINCT left_id, COUNT(*), COUNT(DISTINCT right_id) ' +
      'FROM t GROUP BY left_id',
    source,
  );
  assert(distinct.selected.aggregation);
  assert.equal(distinct.selected.distinct, true);

  const countOnly = prepare(
    'SELECT left_id, COUNT(*) FROM t GROUP BY left_id',
    source,
  );
  assert(countOnly.selected.aggregation);
  const nonDistinct = prepare(
    'SELECT left_id, COUNT(*), SUM(right_id) FROM t GROUP BY left_id',
    source,
  );
  assert(nonDistinct.selected.aggregation);
  const computedKey = prepare(
    'SELECT left_id + 1, COUNT(*), COUNT(DISTINCT right_id) ' +
      'FROM t GROUP BY left_id + 1',
    source,
  );
  assert(computedKey.selected.aggregation);

  const nestedSource = relation(
    joinColumns.filter(({ name }) =>
      name === 'left_id' || name === 'right_id' || name === 'payload'
    ),
    {
    factorizedAggregateGroups: () => factorizedGroupStream(),
  });
  const nestedKey = prepare(
    'SELECT payload.amount, COUNT(*), COUNT(DISTINCT right_id) ' +
      'FROM t GROUP BY payload.amount',
    nestedSource,
  );
  assert(nestedKey.selected.aggregation);
  const nestedEntity = prepare(
    'SELECT left_id, COUNT(*), COUNT(DISTINCT payload.amount) ' +
      'FROM t GROUP BY left_id',
    nestedSource,
  );
  assert(nestedEntity.selected.aggregation);
});

test('uses grouped-count partitions and falls back when workers decline them', async () => {
  const columns: readonly ScopeColumn[] = [
    {
      name: 'id', type: 'integer', distinctValues: 4, icebergType: 'int',
    },
  ];
  let jobs: unknown[] = [];
  const partitioned = relation(columns, {
    exposesDecimalCoefficients: true,
    async *columnBatches() {
      yield columnBatch([[1, 1, 2]]);
    },
    async runColumnPartitions<T>(
      program: URL,
      input: unknown,
    ): Promise<readonly T[] | undefined> {
      jobs.push(input);
      const run = await loadPartitionProgram<T>(program);
      async function* batches() {
        yield { rowCount: 3, columns: { id: [1, 1, 2] } };
      }
      return [await run(batches(), input)];
    },
  });
  const resultPlan = prepare(
    'SELECT id, COUNT(*) FROM t GROUP BY id',
    partitioned,
  );
  assert(resultPlan.execute);
  assert.deepEqual(
    await Array.fromAsync(resultPlan.execute(rowStream())),
    [[1, 2n], [2, 1n]],
  );
  assert.equal(jobs.length, 1);
  assert(jobs[0] && typeof jobs[0] === 'object' && 'groupCounts' in jobs[0]);

  jobs = [];
  const fallback = relation(columns, {
    exposesDecimalCoefficients: true,
    async *columnBatches() {
      yield columnBatch([[1, 1, 2]]);
    },
    async runColumnPartitions<T>(
      _program: URL,
      input: unknown,
    ): Promise<readonly T[] | undefined> {
      jobs.push(input);
      return undefined;
    },
  });
  const fallbackPlan = prepare(
    'SELECT id, COUNT(*) FROM t GROUP BY id',
    fallback,
  );
  assert(fallbackPlan.execute);
  const memorySignal = executionSignal(
    undefined,
    resolveLimits({ maxWorkingMemoryBytes: 4096 }),
  );
  assert.deepEqual(
    await Array.fromAsync(fallbackPlan.execute(rowStream(), memorySignal)),
    [[1, 2n], [2, 1n]],
  );
  assert.equal(jobs.length, 1);
});

test('declines column aggregation for unsupported aggregate expressions', () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer' },
    { name: 'amount', type: 'decimal', icebergType: 'decimal(8,2)' },
  ];
  const keys = [expression('id')];
  const expressionContext = context(columns);
  const filtered = call('SUM(amount) FILTER (WHERE id > 0)');
  const integral = call('COUNT(id)');
  const computedDecimal = call(
    'SUM(CASE WHEN id > 0 THEN amount ELSE 0 END)',
  );

  for (const aggregate of [filtered, integral, computedDecimal]) {
    assert.equal(
      prepareColumnAggregation(keys, [aggregate], expressionContext),
      undefined,
    );
  }
  assert.equal(
    prepareColumnAggregation(keys, [rawCall('sum', [])], expressionContext),
    undefined,
  );
  assert.equal(
    prepareColumnAggregation(
      keys,
      [rawCall('sum', [expression('amount'), expression('amount')])],
      expressionContext,
    ),
    undefined,
  );
  assert.equal(
    prepareColumnAggregation(
      keys,
      [rawCall('sum', [expression('amount')], { ignoreNulls: true })],
      expressionContext,
    ),
    undefined,
  );
});

test('merges parallel and ordered aggregate partitions', async () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer', distinctValues: 4 },
    { name: 'amount', type: 'decimal', icebergType: 'decimal(8,2)' },
  ];
  const parallel = relation(columns, {
    exposesDecimalCoefficients: true,
    async *columnBatches() {
      yield columnBatch([
        [1, 2],
        [decimal('1.00'), decimal('2.00')],
      ], new Map([[1, [100n, 200n]]]));
    },
    async runColumnPartitions<T>(): Promise<readonly T[] | undefined> {
      return [];
    },
  });
  const parallelPlan = prepare(
    'SELECT id, SUM(amount) FROM t GROUP BY id',
    parallel,
  );
  assert(parallelPlan.execute);
  assert.deepEqual(
    await Array.fromAsync(parallelPlan.execute(rowStream())),
    [],
  );

  const orderedColumns: readonly ScopeColumn[] = [
    {
      name: 'id', type: 'integer', distinctValues: 40_000, icebergType: 'int',
    },
    { name: 'amount', type: 'decimal', icebergType: 'decimal(8,2)' },
  ];
  let orderedJob: unknown;
  const ordered = relation(orderedColumns, {
    exposesDecimalCoefficients: true,
    async *columnBatches() {
      yield columnBatch([[1], [decimal('1.00')]], new Map([[1, [100n]]]));
    },
    async runColumnPartitions<T>(
      _program: URL,
      input: unknown,
      _signal?: AbortSignal,
      profileSteps?: readonly { operator: string }[],
    ): Promise<readonly T[] | undefined> {
      orderedJob = input;
      assert.deepEqual(profileSteps?.map(({ operator }) => operator), [
        'Filter',
      ]);
      const run = await loadPartitionProgram<T>(_program);
      async function* batches() {
        yield {
          rowCount: 1,
          columns: { id: [1], amount: [100n] },
        };
      }
      return [await run(batches(), input)];
    },
  });
  const orderedPlan = prepare(
    'SELECT id, SUM(amount) FROM t WHERE id > 0 ' +
      'GROUP BY id HAVING id > 0',
    ordered,
    [],
    new Map(),
    true,
  );
  assert(orderedPlan.execute);
  assert.deepEqual(
    await Array.fromAsync(orderedPlan.execute(
      rowStream(),
      executionSignal(
        undefined,
        resolveLimits({ maxWorkingMemoryBytes: 4096 }),
      ),
    )),
    [[1, decimal('1.00'), decimal('1.00')]],
  );
  assert(
    orderedJob && typeof orderedJob === 'object' && 'having' in orderedJob,
  );
});

test('propagates partition worker errors from aggregate execution', async () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer', distinctValues: 4 },
    { name: 'amount', type: 'decimal', icebergType: 'decimal(8,2)' },
  ];
  const source = relation(columns, {
    exposesDecimalCoefficients: true,
    async *columnBatches() {
      yield columnBatch(
        [[1], [decimal('1.00')]],
        new Map([[1, [100n]]]),
      );
    },
    async runColumnPartitions<T>(): Promise<readonly T[] | undefined> {
      throw new Error('partition worker failed');
    },
  });
  const prepared = prepare(
    'SELECT id, SUM(amount) FROM t GROUP BY id',
    source,
  );
  assert(prepared.execute);
  const signal = executionSignal(
    undefined,
    resolveLimits({ maxWorkingMemoryBytes: 4096 }),
  );
  await assert.rejects(
    Array.fromAsync(prepared.execute(rowStream(), signal)),
    /partition worker failed/,
  );
});

test('filters decimal column batches before aggregation when using a residual', async () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer', distinctValues: 4 },
    { name: 'amount', type: 'decimal', icebergType: 'decimal(8,2)' },
  ];
  let partitionCalls = 0;
  const source = relation(columns, {
    exposesDecimalCoefficients: true,
    async *columnBatches() {
      yield columnBatch([
        [1, 1, 2],
        [decimal('1.00'), decimal('2.00'), decimal('0.50')],
      ], new Map([[1, [100n, 200n, 50n]]]));
    },
    async runColumnPartitions<T>(): Promise<readonly T[] | undefined> {
      partitionCalls++;
      return [];
    },
  });
  const residual = expression('amount > 1.00');
  const prepared = prepare(
    'SELECT id, SUM(amount) FROM t GROUP BY id',
    source,
    [residual],
  );
  assert(prepared.execute);
  const signal = executionSignal(
    undefined,
    resolveLimits({ maxWorkingMemoryBytes: 4096 }),
  );
  assert.deepEqual(
    await Array.fromAsync(prepared.execute(rowStream(), signal)),
    [[1, decimal('2.00'), decimal('2.00')]],
  );
  assert.equal(partitionCalls, 0);
});

test('uses vector aggregates without decimal coefficients and handles missing plans', async () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer', distinctValues: 4 },
  ];
  const source = relation(columns, {
    exposesDecimalCoefficients: false,
    async *columnBatches() {
      yield columnBatch([[1, 1, 2]]);
    },
  });
  const prepared = prepare(
    'SELECT id, COUNT(*) FROM t GROUP BY id',
    source,
  );
  assert(prepared.execute);
  assert.deepEqual(
    await Array.fromAsync(prepared.execute(rowStream())),
    [[1, 2n], [2, 1n]],
  );

  const plain = relation(columns);
  const noAggregate = prepare(
    'SELECT id FROM t',
    plain,
  );
  assert.equal(noAggregate.execute, undefined);
});

test('uses an empty aggregate row when partitioned global input is empty', async () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'amount', type: 'decimal', icebergType: 'decimal(8,2)' },
  ];
  const source = relation(columns, {
    exposesDecimalCoefficients: true,
    async *columnBatches() {
      yield columnBatch([[]], new Map([[0, []]]));
    },
    async runColumnPartitions<T>(): Promise<readonly T[] | undefined> {
      return [];
    },
  });
  const prepared = prepare('SELECT SUM(amount) FROM t', source);
  assert(prepared.execute);
  assert.deepEqual(
    await Array.fromAsync(prepared.execute(rowStream())),
    [[null, null]],
  );
});

test('avoids pre-filtered source batches when subquery state is present', async () => {
  let batchReads = 0;
  const source = relation(joinColumns.slice(0, 1), {
    batches() {
      batchReads++;
      return rowBatches([[99]]);
    },
  });
  const unusedExpression = expression('10');
  const subquery: SubqueryExpression = {
    type: 'integer',
    outerExpressions: [],
    compile: () => () => 10,
    async prepare() {
      return 10;
    },
  };
  const prepared = prepare(
    'SELECT left_id, COUNT(*) FROM t GROUP BY left_id',
    source,
    [],
    new Map([[unusedExpression, subquery]]),
  );
  assert(prepared.execute);
  assert.deepEqual(
    await Array.fromAsync(prepared.execute(rowStream([[1], [2]]))),
    [[1, 1n], [2, 1n]],
  );
  assert.equal(batchReads, 0);
});

test('filters row batches before the general aggregate fallback', async () => {
  const source = relation(
    [{ name: 'left_id', type: 'integer' }],
    { batches: () => rowBatches([[-1], [1], [2]]) },
  );
  const prepared = prepare(
    'SELECT COUNT(*) FROM t',
    source,
    [expression('left_id > 0')],
  );
  assert(prepared.execute);
  assert.deepEqual(
    await Array.fromAsync(prepared.execute(rowStream())),
    [[null, 2n]],
  );
});

test('uses distinct statistics only for eligible aggregate selections', () => {
  const source = relation([
    { name: 'id', type: 'integer', distinctValues: 4 },
  ]);
  const eligible = prepare(
    'SELECT approx_count_distinct(id) FROM t',
    source,
  ).selected;
  assert.deepEqual(puffinDistinctAggregateRow(eligible), [null, 4n]);

  const withoutStatistics = relation([
    { name: 'id', type: 'integer' },
  ]);
  const withUnusedSubquery = new Map<Expr, SubqueryExpression>([[
    expression('1'),
    {
      type: 'integer',
      outerExpressions: [],
      compile: () => () => 1,
      async prepare() { return 1; },
    },
  ]]);
  const cases = [
    prepare('SELECT id FROM t', source).selected,
    prepare(
      'SELECT approx_count_distinct(id) FROM t WHERE id > 0',
      source,
    ).selected,
    prepare(
      'SELECT approx_count_distinct(id) FROM t GROUP BY id',
      source,
    ).selected,
    prepare(
      'SELECT approx_count_distinct(id) FROM t ' +
        'GROUP BY GROUPING SETS (())',
      source,
    ).selected,
    prepare(
      'SELECT approx_count_distinct(id), ' +
        'row_number() OVER (ORDER BY 1) FROM t',
      source,
    ).selected,
    prepare(
      'SELECT approx_count_distinct(id) FROM t HAVING count(*) > 0',
      source,
    ).selected,
    prepare(
      'SELECT approx_count_distinct(id) FROM t',
      source,
      [],
      withUnusedSubquery,
    ).selected,
    prepare('SELECT 1 FROM t GROUP BY ()', source).selected,
    prepare('SELECT count(*) FROM t', source).selected,
    prepare(
      'SELECT approx_count_distinct(id) FILTER (WHERE id > 0) FROM t',
      source,
    ).selected,
    prepare('SELECT approx_count_distinct(id + 1) FROM t', source).selected,
    prepare(
      'SELECT approx_count_distinct(id) FROM t',
      withoutStatistics,
    ).selected,
    prepare(
      'SELECT approx_count_distinct(id) FROM t',
      relation([{ name: 'id', type: 'integer', distinctValues: Number.NaN }]),
    ).selected,
    prepare(
      'SELECT approx_count_distinct(id) FROM t',
      relation([{ name: 'id', type: 'integer', distinctValues: -1 }]),
    ).selected,
  ];
  for (const selection of cases) {
    assert.equal(puffinDistinctAggregateRow(selection), undefined);
  }

  const nested = prepare(
    'SELECT approx_count_distinct(payload) FROM t',
    relation([{
      name: 'payload',
      qualifier: 'items',
      namespace: 'catalog.db',
      type: 'struct',
      icebergFieldType: {
        type: 'struct', fields: [{ id: 1, name: 'amount', type: 'int' }],
      },
    }]),
  ).selected;
  const nestedCall = nested.calls[0];
  assert(nestedCall);
  nestedCall.args[0] = {
    type: 'ref',
    name: 'amount',
    table: { name: 'payload', path: ['catalog', 'db', 'items'] },
  };
  assert.equal(puffinDistinctAggregateRow(nested), undefined);
});

test('automatically spills column aggregates after the memory budget fills', async () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'k', type: 'integer' },
    { name: 'v', type: 'integer' },
    { name: 'flag', type: 'boolean' },
  ];
  const size = 1000;
  const source = relation(columns, {
    rows() { throw new Error('Unexpected row scan'); },
    async *columnBatches() {
      yield columnBatch([
        Array.from({ length: size }, (_, i) => i),
        Array.from({ length: size }, (_, i) => i * 2),
        Array.from({ length: size }, (_, i) => i % 2 === 0),
      ]);
    },
  });
  for (const key of ['k', 'k + 1']) {
    const prepared = prepare(
      `SELECT ${key}, COUNT(*), SUM(v) FILTER (WHERE flag) ` +
        `FROM t GROUP BY ${key}`,
      source,
    );
    assert(prepared.execute);
    assert(prepared.selected.aggregation?.executeAutomaticColumns);
    const signal = executionSignal(undefined, {
      ...resolveLimits({
        maxWorkingMemoryBytes: 32_768,
        maxAggregateSpillBytes: 8_388_608,
      }),
      automaticAggregateSpill: true,
    });
    const rows = await Array.fromAsync(prepared.execute(rowStream(), signal));
    assert.equal(rows.length, size);
    for (const row of rows) {
      const key = row[0];
      assert(typeof key === 'number');
      assert.equal(row[3], 1n);
      assert.equal(row[4], key % 2 === 0 ? BigInt(key * 2) : null);
    }
  }
});
