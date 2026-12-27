import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SqlSession,
  decimal,
  icebergSource,
  memorySource,
  timestamp,
} from '../../../src/index.ts';
import type {
  Column,
  IcebergColumn,
  IcebergField,
  SqlValue,
  TableProviderWithCapabilities,
} from '../../../src/index.ts';
import type {
  ExpressionContext,
  ScopeColumn,
} from '../../../src/expression/expression.ts';
import {
  factorizedAggregateGroups,
  factorizedAggregateRows,
} from '../../../src/query/join/join-factorized-aggregate.ts';
import type {
  JoinExecutionPlan,
} from '../../../src/query/join/join-execution.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import type { SqlRow } from '../../../src/values/values.ts';
import type {
  IcebergScanOptions, ScanTelemetry,
} from '../../../src/table-source/source.ts';
import { requireValue } from '../../../src/shared/require-value.ts';
import {
  statisticsKernel,
} from '../../../src/query/aggregate/aggregate-statistics.ts';
import {
  aggregateKernel,
} from '../../../src/query/aggregate/aggregate-kernels.ts';
import {
  specification,
} from '../../../src/query/aggregate/aggregate-specification.ts';
import {
  prepareAggregateSpecifications,
} from '../../../src/query/aggregate/aggregate-prepare.ts';
import {
  approximateDistinctKernel,
} from '../../../src/query/aggregate/approximate-distinct.ts';
import type { ExprCall } from '../../../src/parser/ast.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import { loadPartitionProgram } from '../../helpers/fixture-values.ts';
import { interval } from '../../../src/values/interval.ts';
import {
  executionSignal,
  workingMemory,
} from '../../../src/runtime/working-memory.ts';
import { resolveLimits } from '../../../src/runtime/limits.ts';

const list = (...elements: SqlValue[]) => ({ kind: 'list', elements });

function near(actual: SqlValue | undefined, expected: number): void {
  assert(typeof actual === 'number');
  assert(
    Math.abs(actual - expected) <= 1e-12 * Math.max(1, Math.abs(expected)),
    `Expected ${expected}, received ${actual}`,
  );
}

function aggregateCall(sql: string): ExprCall {
  const statement = parseSql(`SELECT ${sql}`);
  if (
    statement.type !== 'select' || statement.columns[0]?.expr.type !== 'call'
  ) {
    throw new Error(`Expected an aggregate call: ${sql}`);
  }
  return statement.columns[0].expr;
}

test('aggregates projected in-memory columns with the same exact and null semantics as rows', async () => {
  const columns: readonly IcebergColumn[] = [
    { name: 'tag', type: 'string' },
    { name: 'quantity', type: 'bigint' },
    { name: 'price', type: 'decimal' },
  ];
  const wide = 9007199254740993n;
  const db = new SqlSession()
    .register(
      'items',
      memorySource(
        columns,
        [
          ['west', wide, decimal('1.0')],
          ['east', null, null],
          ['west', 4n, decimal('1.250')],
          [null, -2n, decimal('0.50')],
          ['east', 7n, null],
        ],
        2,
      ),
    )
    .register('empty', memorySource(columns, []));
  const source =
    'SELECT tag, count(*), count(q), sum(q), avg(q), min(q), ' +
    'max(q), sum(price) ' +
    'FROM (SELECT tag, quantity AS q, price FROM items) t';
  const suffix = 'GROUP BY tag ORDER BY tag';
  const batchResult = await db.query(`${source} ${suffix}`);
  const rowQuery =
    'WITH buffered AS (SELECT * FROM items) ' +
    source.replace('FROM items', 'FROM buffered');
  assert.deepEqual(batchResult, await db.query(`${rowQuery} ${suffix}`));
  assert.deepEqual(batchResult.rows, [
    [null, 1n, 1n, -2n, -2, -2n, -2n, decimal('0.50')],
    ['east', 2n, 1n, 7n, 7, 7n, 7n, null],
    [
      'west',
      2n,
      2n,
      wide + 4n,
      Number(wide + 4n) / 2,
      4n,
      wide,
      decimal('2.250'),
    ],
  ]);
  assert.deepEqual((await db.query('SELECT count(*) FROM items')).rows, [
    [5n],
  ]);
  assert.deepEqual(
    (await db.query('SELECT count(*), sum(quantity), avg(price) FROM empty'))
      .rows,
    [[0n, null, null]],
  );

  db.register(
    'integers',
    memorySource(
      [{ name: 'v', type: 'integer' }],
      [[Number.MAX_SAFE_INTEGER], [2], [-Number.MAX_SAFE_INTEGER]],
      2,
    ),
  );
  assert.deepEqual(
    (await db.query('SELECT sum(v), avg(v) FROM integers')).rows,
    [[2n, 2 / 3]],
  );
  assert.deepEqual(
    (await db.query('SELECT sum(v) OVER () FROM integers')).rows,
    [[2n], [2n], [2n]],
  );
});

test('groups adjacent rows when a query has more than two grouping keys', async () => {
  const db = new SqlSession().register(
    'wide_groups',
    memorySource(
      [
        { name: 'first_key', type: 'integer' },
        { name: 'second_key', type: 'integer' },
        { name: 'third_key', type: 'integer' },
        { name: 'amount', type: 'integer' },
      ],
      [
        [1, 1, 1, 5],
        [1, 1, 1, 2],
        [1, 1, 2, 7],
        [1, 1, 2, 4],
        [2, 2, 2, 1],
      ],
    ),
  );
  const result = await db.query(
    'SELECT first_key, second_key, third_key, MIN(amount) ' +
      'FROM wide_groups GROUP BY first_key, second_key, third_key ' +
      'ORDER BY first_key, second_key, third_key',
  );
  const rowResult = await db.query(
    'WITH buffered AS (SELECT * FROM wide_groups) ' +
      'SELECT first_key, second_key, third_key, MIN(amount) ' +
      'FROM buffered GROUP BY first_key, second_key, third_key ' +
      'ORDER BY first_key, second_key, third_key',
  );
  const valuesResult = await new SqlSession().query(
    'SELECT a, b, c, MIN(d) FROM (VALUES ' +
      '(1, 1, 1, 5), (1, 1, 1, 2), (1, 1, 2, 7), ' +
      '(1, 1, 2, 4), (2, 2, 2, 1)) t(a, b, c, d) ' +
      'GROUP BY a, b, c ORDER BY a, b, c',
  );

  assert.deepEqual(result.rows, [
    [1, 1, 1, 2],
    [1, 1, 2, 4],
    [2, 2, 2, 1],
  ]);
  assert.deepEqual(rowResult, result);
  assert.deepEqual(valuesResult.rows, result.rows);
});

test('binds aggregate filters, vectors, distinct counts, and weighted rows', () => {
  const context: ExpressionContext = {
    columns: [{ name: 'v', type: 'integer' }],
    parameters: [],
  };
  const rowsCount = specification(aggregateCall('COUNT(*)'), context, true);
  assert.equal(rowsCount.vector?.slot, 'rows');
  const rowsState = rowsCount.create();
  rowsCount.addFactorized?.(rowsState, 4n, 1n);
  assert.equal(rowsCount.finish(rowsState), 4n);

  const vectorSum = specification(aggregateCall('SUM(v)'), context, true);
  assert.equal(vectorSum.vector?.slot, 0);
  const sumState = vectorSum.create();
  vectorSum.add(sumState, [2]);
  vectorSum.add(sumState, [3]);
  vectorSum.addWeighted(sumState, [4], 1n);
  assert.equal(vectorSum.finish(sumState), 9n);
  assert.throws(
    () => vectorSum.addWeighted(sumState, [1], 2n),
    { sqlCode: 'INTERNAL_ERROR' },
  );

  const weightedCount = specification(
    aggregateCall('COUNT(v)'), context,
  );
  const weightedState = weightedCount.create();
  weightedCount.addWeighted(weightedState, [1], 0n);
  weightedCount.addWeighted(weightedState, [null], 2n);
  weightedCount.addWeighted(weightedState, [1], 3n);
  assert.equal(weightedCount.finish(weightedState), 3n);
  assert.throws(
    () => weightedCount.addFactorized?.(weightedState, 1n, 1n),
    { sqlCode: 'INTERNAL_ERROR' },
  );

  const distinctCount = specification(
    aggregateCall('COUNT(DISTINCT v)'), context, true,
  );
  assert.equal(distinctCount.vector?.slot, 0);
  const distinctState = distinctCount.create();
  distinctCount.add(distinctState, [1]);
  distinctCount.add(distinctState, [1]);
  distinctCount.add(distinctState, [null]);
  assert.equal(distinctCount.finish(distinctState), 1n);
  distinctCount.addWeighted(distinctState, [2], 3n);
  assert.equal(distinctCount.finish(distinctState), 2n);
  const factorizedDistinct = distinctCount.create();
  distinctCount.addFactorized?.(factorizedDistinct, 0n, 3n);
  assert.equal(distinctCount.finish(factorizedDistinct), 3n);

  const filtered = specification(
    aggregateCall('COUNT(v) FILTER (WHERE v > 0)'), context, true,
  );
  assert(filtered.vector?.filter);
  assert.equal(filtered.vector.filter(
    { vectors: [{ get: () => 2 }], index: 0 }), true
  );
  assert.equal(filtered.vector.filter(
    { vectors: [{ get: () => null }], index: 0 }), null
  );
  const filteredState = filtered.create();
  filtered.add(filteredState, [-1]);
  filtered.add(filteredState, [2]);
  filtered.addWeighted(filteredState, [3], 4n);
  filtered.addWeighted(filteredState, [-2], 4n);
  assert.equal(filtered.finish(filteredState), 5n);
  assert.throws(() => specification(
    aggregateCall('COUNT(v) FILTER (WHERE 1)'), context,
  ), { sqlCode: 'INVALID_ARGUMENT' });

  const tupleCount = specification(
    aggregateCall('COUNT(v, v + 1)'), context,
  );
  const tupleState = tupleCount.create();
  tupleCount.add(tupleState, [2]);
  tupleCount.add(tupleState, [null]);
  assert.equal(tupleCount.finish(tupleState), 1n);
  const distinctTupleCount = specification(
    aggregateCall('COUNT(DISTINCT v, v + 1)'), context,
  );
  const distinctTupleState = distinctTupleCount.create();
  distinctTupleCount.add(distinctTupleState, [2]);
  distinctTupleCount.add(distinctTupleState, [2]);
  distinctTupleCount.add(distinctTupleState, [null]);
  assert.equal(distinctTupleCount.finish(distinctTupleState), 1n);
  const distinctPair = specification(
    aggregateCall('CORR(DISTINCT v, v)'), context,
  );
  const distinctPairState = distinctPair.create();
  distinctPair.add(distinctPairState, [2]);
  distinctPair.add(distinctPairState, [2]);
  distinctPair.add(distinctPairState, [3]);
  assert.equal(distinctPair.finish(distinctPairState), 1);

  assert.throws(() => specification({
    ...aggregateCall('COUNT(*)'), distinct: 'distinct',
  }, context), { sqlCode: 'INVALID_ARGUMENT' });
  assert.throws(() => specification({
    ...aggregateCall('SUM(v)'), ignoreNulls: true,
  }, context), { sqlCode: 'INVALID_ARGUMENT' });
  assert.throws(() => specification(
    aggregateCall('FIRST(v, 1)'), context,
  ), { sqlCode: 'INVALID_ARGUMENT' });
  assert.throws(() => specification({
    ...aggregateCall('SUM(v)'), function: { name: 'not_an_aggregate' },
  }, context), { sqlCode: 'INTERNAL_ERROR' });

  const invalidTypes: readonly [string, ExpressionContext][] = [
    ['SUM(v)', { columns: [{ name: 'v', type: 'string' }], parameters: [] }],
    ['COUNT_IF(v)', context],
    [
      'BIT_AND(v)',
      { columns: [{ name: 'v', type: 'decimal' }], parameters: [] },
    ],
    ['APPROX_COUNT_DISTINCT(v)', {
      columns: [{ name: 'v', type: 'variant' }], parameters: [],
    }],
    ['MIN(v)', { columns: [{ name: 'v', type: 'map' }], parameters: [] }],
    ['MIN_BY(v, rank)', {
      columns: [
        { name: 'v', type: 'integer' },
        { name: 'rank', type: 'map' },
      ],
      parameters: [],
    }],
    ['COLLECT_SET(v)', {
      columns: [{ name: 'v', type: 'map' }], parameters: [],
    }],
  ];
  for (const [sql, invalidContext] of invalidTypes) {
    assert.throws(() => specification(
      aggregateCall(sql), invalidContext,
    ), { sqlCode: 'INVALID_ARGUMENT' }, sql);
  }

  const approximate = specification(
    aggregateCall('APPROX_COUNT_DISTINCT(v)'),
    {
      ...context,
      useDistinctStatistics: true,
      columns: [{ name: 'v', type: 'integer', distinctValues: 20 }],
    },
  );
  assert.equal(approximate.finish(approximate.create()), 20n);
  const nestedApproximateCall =
    aggregateCall('APPROX_COUNT_DISTINCT(payload)');
  nestedApproximateCall.args[0] = {
    type: 'ref',
    name: 'amount',
    table: { name: 'payload', path: ['catalog', 'db', 'items'] },
  };
  const nestedApproximate = specification(
    nestedApproximateCall,
    {
      columns: [{
        name: 'payload',
        qualifier: 'items',
        namespace: 'catalog.db',
        type: 'struct',
        icebergFieldType: {
          type: 'struct', fields: [{ id: 1, name: 'amount', type: 'int' }],
        },
      }],
      parameters: [],
      useDistinctStatistics: true,
    },
  );
  assert.equal(nestedApproximate.vector, undefined);
  const computedApproximateCall =
    aggregateCall('APPROX_COUNT_DISTINCT(v)');
  const computedArgument = computedApproximateCall.args[0];
  assert(computedArgument);
  const computedApproximate = specification(
    computedApproximateCall,
    {
      ...context,
      useDistinctStatistics: true,
      columns: [{ name: 'v', type: 'integer', distinctValues: 20 }],
      computed: new Map([[computedArgument, () => 1]]),
    },
  );
  assert.notEqual(
    computedApproximate.finish(computedApproximate.create()),
    20n,
  );

  const decimalContext: ExpressionContext = {
    columns: [{ name: 'v', type: 'decimal' }],
    parameters: [],
  };
  const coefficientSum = specification(
    aggregateCall('SUM(v)'),
    decimalContext,
    false,
    {
      scale: 2,
      read: (row) => {
        const value = row[0];
        if (value === null) {
          return null;
        }
        if (typeof value !== 'bigint') {
          throw new Error('Expected a bigint coefficient');
        }
        return value;
      },
    },
  );
  const coefficientState = coefficientSum.create();
  coefficientSum.add(coefficientState, [120n]);
  coefficientSum.add(coefficientState, [null]);
  assert.deepEqual(coefficientSum.finish(coefficientState), decimal('1.20'));

  const repeated = aggregateCall('COUNT(v)');
  const prepared = prepareAggregateSpecifications(
    [repeated, { ...repeated }],
    context,
    context,
    true,
  );
  assert.equal(prepared.specs.length, 1);
  assert.equal(prepared.uniqueCalls.length, 1);
});

test('merges aggregate states across nulls, ties, and decimal bounds', () => {
  const minimum = aggregateKernel('min', 'integer', false);
  const minLeft = minimum.create();
  const minRight = minimum.create();
  minimum.add(minLeft, 3, null);
  minimum.add(minRight, 4, null);
  assert.equal(minimum.finish(minimum.merge(minimum.create(), minLeft)), 3);
  assert.equal(minimum.finish(minimum.merge(minLeft, minimum.create())), 3);
  assert.equal(minimum.finish(minimum.merge(minLeft, minRight)), 3);
  assert.equal(minimum.finish(minimum.merge(minRight, minLeft)), 3);

  const maximum = aggregateKernel('max', 'integer', false);
  const maxLeft = maximum.create();
  const maxRight = maximum.create();
  maximum.add(maxLeft, 3, null);
  maximum.add(maxRight, 4, null);
  assert.equal(maximum.finish(maximum.merge(maxLeft, maxRight)), 4);
  assert.equal(maximum.finish(maximum.merge(maxRight, maxLeft)), 4);

  const disjunction = aggregateKernel('bool_or', 'boolean', false);
  const yes = disjunction.create();
  const no = disjunction.create();
  disjunction.add(yes, true, null);
  disjunction.add(no, false, null);
  assert.equal(disjunction.finish(disjunction.merge(yes, no)), true);
  assert.equal(disjunction.finish(disjunction.merge(no, yes)), true);
  assert.equal(disjunction.finish(disjunction.merge(no, no)), false);

  const sum = aggregateKernel('sum', 'double', false);
  const partialSum = sum.create();
  sum.add(partialSum, 1.5, null);
  assert.equal(sum.finish(sum.merge(partialSum, sum.create())), 1.5);
  assert.equal(sum.finish(sum.merge(sum.create(), partialSum)), 1.5);
  const emptySum = sum.create();
  sum.add(emptySum, null, null);
  assert.equal(sum.finish(emptySum), null);
  const otherSum = sum.create();
  sum.add(otherSum, 2.5, null);
  assert.equal(sum.finish(sum.merge(partialSum, otherSum)), 4);

  const averageDouble = aggregateKernel('avg', 'double', false);
  const averageValues = averageDouble.create();
  averageDouble.add(averageValues, 1, null);
  averageDouble.add(averageValues, 3, null);
  assert.equal(averageDouble.finish(averageValues), 2);

  const integerSum = aggregateKernel('sum', 'bigint', false);
  const integerLeft = integerSum.create();
  const integerRight = integerSum.create();
  integerSum.add(integerLeft, Number.MAX_SAFE_INTEGER, null);
  integerSum.add(integerRight, 1, null);
  assert.equal(
    integerSum.finish(integerSum.merge(integerLeft, integerRight)),
    BigInt(Number.MAX_SAFE_INTEGER) + 1n,
  );
  const smallIntegerLeft = integerSum.create();
  const smallIntegerRight = integerSum.create();
  integerSum.add(smallIntegerLeft, 2, null);
  integerSum.add(smallIntegerRight, 3, null);
  assert.equal(
    integerSum.finish(integerSum.merge(smallIntegerLeft, smallIntegerRight)),
    5n,
  );

  const average = aggregateKernel('avg', 'interval day', false);
  const partialAverage = average.create();
  average.add(partialAverage, interval(86_400_000_000n, 'interval day'), null);
  average.add(partialAverage, interval(172_800_000_000n, 'interval day'), null);
  assert.deepEqual(average.finish(partialAverage),
    interval(129_600_000_000n, 'interval day to second'));

  const decimalSum = aggregateKernel(
    'sum', 'decimal', false, { precision: 38, scale: 2 },
  );
  const mixedScales = decimalSum.create();
  decimalSum.add(mixedScales, decimal('1.2'), null);
  decimalSum.add(mixedScales, decimal('0.03'), null);
  assert.deepEqual(decimalSum.finish(mixedScales), decimal('1.23'));
  const decreasingScale = decimalSum.create();
  decimalSum.add(decreasingScale, decimal('1.20'), null);
  decimalSum.add(decreasingScale, decimal('3'), null);
  assert.deepEqual(decimalSum.finish(decreasingScale), decimal('4.20'));

  const boundedDecimalSum = aggregateKernel(
    'sum', 'decimal', false, { precision: 5, scale: 0 },
  );
  const addBoundedCoefficient = requireValue(
    boundedDecimalSum.addDecimalCoefficient,
    'Missing bounded decimal coefficient path',
  );
  const positiveBound = boundedDecimalSum.create();
  addBoundedCoefficient(positiveBound, 999_999_999_999_999, 0);
  assert.throws(
    () => addBoundedCoefficient(positiveBound, 1, 0),
    { sqlCode: 'NUMERIC_OUT_OF_RANGE' },
  );
  const negativeBound = boundedDecimalSum.create();
  addBoundedCoefficient(negativeBound, -999_999_999_999_999, 0);
  assert.throws(
    () => addBoundedCoefficient(negativeBound, -1, 0),
    { sqlCode: 'NUMERIC_OUT_OF_RANGE' },
  );

  const integerDecimalSum = aggregateKernel(
    'sum', 'decimal', false, { precision: 38, scale: 0 },
  );
  const numericCoefficient = integerDecimalSum.create();
  const addCoefficient = requireValue(
    integerDecimalSum.addDecimalCoefficient,
    'Missing decimal coefficient path',
  );
  addCoefficient(numericCoefficient, Number.MAX_SAFE_INTEGER, 0);
  addCoefficient(numericCoefficient, 1, 0);
  assert.deepEqual(
    integerDecimalSum.finish(numericCoefficient),
    decimal('9007199254740992'),
  );
  const decimalAverage = aggregateKernel(
    'avg', 'decimal', false, { precision: 38, scale: 0 },
  );
  const averageCoefficient = decimalAverage.create();
  const addAverageCoefficient = requireValue(
    decimalAverage.addDecimalCoefficient,
    'Missing decimal average coefficient path',
  );
  addAverageCoefficient(averageCoefficient, 10, 0);
  addAverageCoefficient(averageCoefficient, 20, 0);
  assert.deepEqual(
    decimalAverage.finish(averageCoefficient),
    decimal('15.0000'),
  );
  const overflow = integerDecimalSum.create();
  integerDecimalSum.add(overflow, decimal('9'.repeat(38)), null);
  assert.throws(() => integerDecimalSum.add(overflow, decimal('1'), null), {
    sqlCode: 'NUMERIC_OUT_OF_RANGE',
  });
});

test('merges approximate distinct registers and honors precomputed estimates', () => {
  const kernel = approximateDistinctKernel();
  const empty = kernel.create();
  assert.equal(kernel.finish(empty), 0n);
  kernel.add(empty, null, null);
  assert.equal(kernel.finish(empty), 0n);

  const left = kernel.create();
  const right = kernel.create();
  kernel.add(left, 'alpha', null);
  kernel.add(left, 'beta', null);
  kernel.add(right, 'beta', null);
  kernel.add(right, 'gamma', null);
  const leftEstimate = kernel.finish(left);
  assert(typeof leftEstimate === 'bigint' && leftEstimate > 0n);
  assert.equal(
    kernel.finish(kernel.merge(kernel.create(), kernel.create())), 0n,
  );
  assert.equal(
    kernel.finish(kernel.merge(left, kernel.create())), kernel.finish(left),
  );
  assert.equal(
    kernel.finish(kernel.merge(kernel.create(), right)), kernel.finish(right),
  );
  const merged = kernel.merge(left, right);
  const mergedEstimate = kernel.finish(merged);
  assert(
    typeof mergedEstimate === 'bigint' &&
      mergedEstimate >= leftEstimate,
  );

  const highCardinality = kernel.create();
  for (let value = 0; value < 10_000; value++) {
    kernel.add(highCardinality, value, null);
  }
  const highEstimate = kernel.finish(highCardinality);
  assert(typeof highEstimate === 'bigint' && highEstimate > 2_560n);

  const signal = executionSignal(
    undefined,
    resolveLimits({ maxWorkingMemoryBytes: 4_096 }),
  );
  assert(signal);
  const budget = workingMemory(signal);
  assert(budget);
  const memory = budget.reserve('Aggregate');
  const measured = kernel.create();
  kernel.add(measured, 'tracked', null, memory);
  assert(budget.peakBytes > 0);
  memory.release();

  for (const estimate of [Number.NaN, Infinity, -1]) {
    assert.equal(approximateDistinctKernel(estimate).finish({}), 0n);
  }
  const knownKernel = approximateDistinctKernel(4.6);
  const known = knownKernel.create();
  knownKernel.add(known, 'ignored', null);
  assert.equal(knownKernel.finish(known), 5n);
  assert.deepEqual(knownKernel.merge(known, left), {});
});

test('evaluates residual predicates before reading decimal coefficients for aggregates', async () => {
  const columns: readonly IcebergColumn[] = [
    { name: 'id', type: 'integer' },
    { name: 'amount', type: 'decimal', icebergType: 'decimal(8,2)' },
  ];
  const ids = [1, 2, null, 4];
  const amounts = [100n, 250n, 1_000n, 450n];
  const reads: number[] = [];
  const db = new SqlSession().register('items', {
    columns,
    exposesDecimalCoefficients: true,
    async *scan({ columns }) {
      yield {
        rowCount: ids.length,
        vectors: columns.map(({ name }) =>
          name === 'id'
            ? {
                get: (index) =>
                  requireValue(ids[index], 'Missing fixture ID'),
              }
            : {
                get: (index) =>
                  decimal(
                    requireValue(amounts[index], 'Missing fixture amount'),
                    2,
                  ),
                decimalCoefficient(index) {
                  reads.push(index);
                  return requireValue(
                    amounts[index],
                    'Missing fixture amount',
                  );
                },
              },
        ),
      };
    },
    async runColumnPartitions() {
      assert.fail('The partition program would skip the residual predicate');
    },
  });
  const query = 'SELECT count(*), sum(amount) FROM items WHERE id % 2 = 0';
  assert.deepEqual((await db.query(query)).rows, [[2n, decimal('7.00')]]);
  assert.deepEqual(reads, [1, 3]);
  const plan = await db.explainAnalyze(query);
  const filter = plan.inputs?.[0]?.inputs?.[0];
  assert.equal(filter?.operator, 'Filter');
  assert.equal(filter.outputRows, 2n);
  assert.equal(filter.inputs?.[0]?.outputRows, 4n);
});

test('column aggregates preserve exact decimal totals and share counts across batches', async () => {
  const columns: readonly IcebergColumn[] = [
    { name: 'tag', type: 'string' },
    { name: 'price', type: 'decimal', icebergType: 'decimal(20,2)' },
  ];
  const table: TableProviderWithCapabilities = {
    columns,
    exposesDecimalCoefficients: true,
    async *scan({ columns: requested }) {
      for (const [tag, price] of [
        ['a', 9007199254740993n],
        ['a', 2n],
        ['b', null],
      ] satisfies [string, bigint | null][]) {
        yield {
          rowCount: 1,
          vectors: requested.map(({ name }) =>
            name === 'tag'
              ? { get: () => tag }
              : {
                  get: () => (price === null ? null : decimal(price, 2)),
                  decimalCoefficient: () => price,
                },
          ),
        };
      }
    },
  };
  const query =
    'SELECT tag, sum(price * 1.01), avg(price * 1.01), ' +
    'count(*) FROM t GROUP BY tag ORDER BY tag';
  const column = new SqlSession().register('t', table);
  const row = new SqlSession().register('t', {
    ...table,
    exposesDecimalCoefficients: false,
  });
  assert.deepEqual(await column.query(query), await row.query(query));
  assert.deepEqual((await column.query(query)).rows[1], [
    'b',
    null,
    null,
    1n,
  ]);
});

test('column aggregates keep totals and products exact past the safe integer range', async () => {
  const amount = 999999999999999n;
  const columns: readonly IcebergColumn[] = [
    { name: 'amount', type: 'decimal', icebergType: 'decimal(15,2)' },
  ];
  const sql = new SqlSession().register('t', {
    columns,
    exposesDecimalCoefficients: true,
    async *scan() {
      yield {
        rowCount: 12,
        vectors: [
          {
            get: () => decimal(amount, 2),
            decimalCoefficient: () => amount,
          },
        ],
      };
    },
  });
  assert.deepEqual(
    (await sql.query('SELECT sum(amount), sum(amount * 123.45) FROM t'))
      .rows,
    [[decimal(12n * amount, 2), decimal(12n * amount * 12345n, 4)]],
  );
});

test('merges exact partial column aggregates across scan partitions', async () => {
  const fields: readonly IcebergField[] = [
    { name: 'tag', type: 'string', distinctValues: 2 },
    { name: 'amount', type: 'decimal(16,2)' },
  ];
  const sql = new SqlSession({
    limits: { maxWorkingMemoryBytes: null },
  }).register(
    't',
    icebergSource(
      {
        schema: {
          fields: [
            requireValue(fields[0], 'Missing fixture field'),
            { name: 'amount', type: 'decimal(16, 2)' },
          ],
        },
        exactColumnPredicates: true,
        scanColumns() {
          assert.fail('Expected partitioned execution');
        },
        async runLocalColumnPartitions<T>(
          request: IcebergScanOptions,
          program: URL,
          input: unknown,
          observers?: ScanTelemetry,
        ): Promise<readonly T[]> {
          assert.equal(request.decimalRepresentation, 'coefficient');
          observers?.partitionRows?.(4n);
          observers?.readObserver('data.parquet', 150);
          observers?.dataFileObserver('data.parquet');
          const run = await loadPartitionProgram<T>(program);
          async function* first() {
            yield {
              rowCount: 2,
              columns: {
                tag: ['a', 'b'],
                amount: [9007199254740993n, null],
              },
            };
          }
          async function* second() {
            yield {
              rowCount: 2,
              columns: { tag: ['a', 'b'], amount: [3n, null] },
            };
          }
          return [await run(first(), input), await run(second(), input)];
        },
      },
      { fields },
    ),
  );
  const query = 'SELECT tag, sum(amount), avg(amount), count(*) FROM t ' +
    'GROUP BY tag ORDER BY tag';
  const { rows } = await sql.query(query);
  assert.deepEqual(rows[0], [
    'a',
    decimal('90071992547409.96'),
    decimal('45035996273704.980000'),
    2n,
  ]);
  assert.deepEqual(rows[1], ['b', null, null, 2n]);
  const plan = (await sql.query(`EXPLAIN ANALYZE ${query}`)).rows;
  const scan = plan.find((row) => row[1] === 'Scan');
  assert.equal(scan?.[4], 4n);
  assert.equal(scan?.[6], 1n);
  assert.equal(scan?.[8], 150n);
});

test('returns the empty global decimal aggregate when no files are planned', async () => {
  const fields: readonly IcebergField[] = [
    { name: 'amount', type: 'decimal(20,2)' },
  ];
  let scans = 0;
  let partitions = 0;
  const sql = new SqlSession({
    limits: { maxWorkingMemoryBytes: null },
  }).register(
    't',
    icebergSource(
      {
        schema: { fields },
        exactColumnPredicates: true,
        scanColumns() {
          scans++;
          throw new Error('The pruned table must not be scanned');
        },
        async runLocalColumnPartitions() {
          partitions++;
          return [];
        },
      },
      { fields },
    ),
  );

  assert.deepEqual(
    await sql.query('SELECT SUM(amount), COUNT(*) FROM t'),
    {
      columns: [
        { name: 'sum(amount)', type: 'decimal', icebergType: 'decimal(30,2)' },
        { name: 'count_star()', type: 'bigint' },
      ],
      rows: [[null, 0n]],
    },
  );
  assert.equal(partitions, 1);
  assert.equal(scans, 0);
});

test('merges ordered groups at partition boundaries before applying HAVING', async () => {
  const fields: readonly IcebergField[] = [
    { name: 'id', type: 'long', distinctValues: 100_000 },
    { name: 'amount', type: 'decimal(15,2)' },
  ];
  const parts: readonly (readonly SqlValue[][])[] = [
    [
      [1n, 100n],
      [2n, 310n],
    ],
    [
      [2n, 400n],
      [3n, 200n],
      [4n, 900n],
      [5n, 100n],
    ],
  ];
  const query =
    'SELECT id, sum(amount) FROM t GROUP BY id HAVING ' +
    'sum(amount) > 6 ORDER BY id';
  for (const reordered of [false, true]) {
    const scans = reordered ? parts.toReversed() : parts;
    const batches = async function* (index: number) {
      const rows = requireValue(scans[index], 'Missing fixture partition');
      yield {
        rowCount: rows.length,
        columns: {
          id: rows.map(([id]) => id),
          amount: rows.map(([, amount]) => amount),
        },
      };
    };
    let fallback = false;
    const sql = new SqlSession({
      limits: { maxWorkingMemoryBytes: null },
    }).register(
      't',
      icebergSource(
        {
          schema: { fields },
          exactColumnPredicates: true,
          async *scanColumns() {
            fallback = true;
            yield* batches(0);
            yield* batches(1);
          },
          async runLocalColumnPartitions<T>(
            _request: IcebergScanOptions,
            program: URL,
            input: unknown,
          ): Promise<readonly T[]> {
            const run = await loadPartitionProgram<T>(program);
            return [
              await run(batches(0), input),
              await run(batches(1), input),
            ];
          },
        },
        { fields },
      ),
    );
    assert.deepEqual((await sql.query(query)).rows, [
      [2n, decimal('7.10')],
      [4n, decimal('9.00')],
    ]);
    assert.equal(fallback, reordered);
  }
});

test('counts filtered right matches per left row before grouping a left join', async () => {
  const fields: readonly IcebergField[] = [
    { name: 'customer', type: 'long' },
    { name: 'amount', type: 'long' },
    { name: 'note', type: 'string' },
    { name: 'id', type: 'long', required: true },
  ];
  const wide = 9007199254740993n;
  const parts: readonly (readonly SqlValue[][])[] = [
    [
      [wide, 1n, 'sale', 1n],
      [wide, null, 'sale', 2n],
      [2n, 3n, 'cancelled', 3n],
    ],
    [
      [wide, 4n, 'sale', 4n],
      [2n, 5n, null, 5n],
      [null, 6n, 'sale', 6n],
    ],
  ];
  const batches = async function* (
    index: number,
    columns: readonly string[],
  ) {
    const rows = requireValue(parts[index], 'Missing fixture partition');
    yield {
      rowCount: rows.length,
      columns: Object.fromEntries(
        columns.map((name) => [
          name,
          rows.map(
            (row) => row[fields.findIndex((field) => field.name === name)],
          ),
        ]),
      ),
    };
  };
  let runs = 0;
  const sql = new SqlSession({
    limits: { maxWorkingMemoryBytes: null },
  }).register(
    'orders',
    icebergSource(
      {
        schema: { fields },
        exactColumnPredicates: true,
        async *scanColumns({ columns }) {
          yield* batches(0, columns);
          yield* batches(1, columns);
        },
        async runLocalColumnPartitions<T>(
          { columns }: IcebergScanOptions,
          program: URL,
          input: unknown,
        ): Promise<readonly T[]> {
          runs++;
          const run = await loadPartitionProgram<T>(program);
          return [
            await run(batches(0, columns), input),
            await run(batches(1, columns), input),
          ];
        },
      },
      { fields },
    ),
  );
  const query =
    'SELECT c.customer, count(o.amount) FROM (VALUES (' +
    `${wide}` +
    '), (' +
    `${wide}` +
    '), (2), (NULL)) AS c(customer)\n' +
    '    LEFT JOIN orders o ON c.customer = o.customer AND ' +
    "o.note NOT LIKE 'cancel%'\n" +
    '    GROUP BY c.customer ORDER BY c.customer NULLS LAST';
  assert.deepEqual((await sql.query(query)).rows, [
    [2n, 0n],
    [wide, 4n],
    [null, 0n],
  ]);
  const coverage = query.replace(
    'count(o.amount)',
    'count(*) - count(o.id), count(o.id)',
  );
  assert.deepEqual((await sql.query(coverage)).rows, [
    [2n, 1n, 0n],
    [wide, 0n, 6n],
    [null, 1n, 0n],
  ]);
  assert.equal(runs, 2);
  const nullable = query.replace(
    'count(o.amount)',
    'count(*), count(o.amount)',
  );
  assert.deepEqual((await sql.query(nullable)).rows, [
    [2n, 1n, 0n],
    [wide, 6n, 4n],
    [null, 1n, 0n],
  ]);
  assert.equal(runs, 2);
});

test('counts tuples and boolean predicates with SQL null and DISTINCT semantics', async () => {
  const sql = new SqlSession();
  const source = `FROM (VALUES (1, 2, true), (1, 2, true), (1, 3, false),
    (NULL, 2, true), (2, NULL, NULL), (NULL, NULL, NULL)) t(a, b, flag)`;
  const result = await sql.query(
    'SELECT count(*), count(a,b), count(DISTINCT a,b), ' +
      'count_if(flag),\n' +
      '    count_if(DISTINCT flag), every(flag), some(flag), ' +
      'bool_and(flag), bool_or(flag), count(*) FILTER (WHERE ' +
      'flag) ' +
      `${source}`,
  );
  assert.deepEqual(result.rows, [
    [6n, 3n, 2n, 3n, 1n, false, true, false, true, 3n],
  ]);
  assert.deepEqual(
    (
      await sql.query(
        'SELECT count(a,b), count_if(flag), every(flag), any(flag) ' +
          `${source}` +
          ' WHERE FALSE',
      )
    ).rows,
    [[0n, 0n, null, null]],
  );
  assert.deepEqual(
    (
      await sql.query(
        'SELECT count_if(flag), every(flag), any(flag) ' +
          `${source}` +
          ' WHERE flag IS NULL',
      )
    ).rows,
    [[0n, null, null]],
  );
});

test('factorized join aggregates match the budgeted row path', async () => {
  const leftColumns: readonly Column[] = [
    { name: 'join_id', type: 'integer' },
    { name: 'category', type: 'string' },
    { name: 'entity', type: 'string' },
  ];
  const rightColumns: readonly Column[] = [
    { name: 'join_id', type: 'integer' },
    { name: 'bucket', type: 'string' },
    { name: 'entity', type: 'string' },
  ];
  const leftRows: readonly SqlValue[][] = [
    [1, 'A', 'u1'],
    [1, 'A', 'u2'],
    [1, 'B', 'u1'],
    [1, 'B', null],
    [2, 'C', 'u3'],
    [null, 'N', 'u4'],
  ];
  const rightRows: readonly SqlValue[][] = [
    [1, 'X', 'p1'],
    [1, 'X', 'p1'],
    [1, 'Y', 'p2'],
    [2, 'Z', null],
    [2, 'Z', 'p3'],
    [null, 'N', 'p4'],
  ];
  const fast = new SqlSession()
    .register('left_side', memorySource(leftColumns, leftRows))
    .register('right_side', memorySource(rightColumns, rightRows))
    .register(
      'empty_side',
      memorySource([{ name: 'join_id', type: 'integer' }], []),
    );
  const budgeted = new SqlSession({
    limits: { maxWorkingMemoryBytes: 1024 * 1024 },
  })
    .register('left_side', memorySource(leftColumns, leftRows))
    .register('right_side', memorySource(rightColumns, rightRows))
    .register(
      'empty_side',
      memorySource([{ name: 'join_id', type: 'integer' }], []),
    );
  const source =
    ' FROM left_side AS l JOIN right_side AS r ON l.join_id = r.join_id ' +
    'GROUP BY l.category, r.bucket ORDER BY l.category, r.bucket';
  const queries = [
    {
      sql: 'SELECT l.category, r.bucket, count(*), ' +
        'count(DISTINCT l.entity)' + source,
      expected: [
        ['A', 'X', 4n, 2n],
        ['A', 'Y', 2n, 2n],
        ['B', 'X', 4n, 1n],
        ['B', 'Y', 2n, 1n],
        ['C', 'Z', 2n, 1n],
      ],
    },
    {
      sql: 'SELECT l.category, r.bucket, count(*), ' +
        'count(DISTINCT r.entity)' + source,
      expected: [
        ['A', 'X', 4n, 1n],
        ['A', 'Y', 2n, 1n],
        ['B', 'X', 4n, 1n],
        ['B', 'Y', 2n, 1n],
        ['C', 'Z', 2n, 1n],
      ],
    },
  ];
  for (const { sql, expected } of queries) {
    const optimized = await fast.query(sql);
    assert.deepEqual(optimized.rows, expected);
    assert.deepEqual((await budgeted.query(sql)).rows, optimized.rows);
  }
  const emptyJoin =
    'SELECT count(*), count(DISTINCT l.entity) ' +
    'FROM left_side AS l JOIN empty_side AS r ON l.join_id = r.join_id';
  assert.deepEqual((await fast.query(emptyJoin)).rows, [[0n, 0n]]);
  assert.deepEqual(
    (await budgeted.query(emptyJoin)).rows,
    (await fast.query(emptyJoin)).rows,
  );
});

test('summarizes factorized join rows and grouped distinct values', async () => {
  const leftColumns: readonly ScopeColumn[] = [
    { name: 'join_id', type: 'integer' },
    { name: 'category', type: 'string' },
    { name: 'entity', type: 'integer' },
  ];
  const rightColumns: readonly ScopeColumn[] = [
    { name: 'join_id', type: 'integer' },
    { name: 'bucket', type: 'string' },
    { name: 'entity', type: 'integer' },
  ];
  const leftRows: readonly SqlRow[] = [
    [1, 'a', 10],
    [1, 'a', 10],
    [1, 'b', null],
    [3, 'unmatched', 30],
    [null, 'null-key', 40],
  ];
  const rightRows: readonly SqlRow[] = [
    [1, 'x', 20],
    [1, 'y', null],
    [2, 'right-only', 2],
    [null, 'null-key', 3],
  ];
  const rows = (values: readonly SqlRow[]) => (async function* () {
    yield* values;
  })();
  const relation = (
    columns: readonly ScopeColumn[],
    values: readonly SqlRow[],
    columnBatches = false,
  ): Relation => ({
    columns,
    plan: { operator: 'Test' },
    rows: () => rows(values),
    ...(columnBatches && {
      async *columnBatches() {
        yield {
          rowCount: values.length,
          vectors: columns.map((_column, slot) => ({
            get: (index: number) => values[index]?.[slot] ?? null,
          })),
        };
      },
    }),
  });
  const left = relation(leftColumns, leftRows, true);
  const right = relation(rightColumns, rightRows);
  const plan: JoinExecutionPlan = {
    left,
    right,
    type: 'INNER JOIN',
    keys: [[0, 0]],
    leftKeys: [0],
    rightKeys: [0],
    coercions: undefined,
    predicates: [],
    predicateSlots: undefined,
    named: undefined,
    kept: undefined,
    project: (row) => row,
    leftSlots: [0, 1, 2],
    rightSlots: [0, 1, 2],
    preserveLeft: false,
    preserveRight: false,
    defaultBuildRight: true,
    canPropagate: undefined,
  };

  const aggregateRows = factorizedAggregateRows(plan);
  assert(aggregateRows);
  assert.equal(aggregateRows([6], 2), undefined);
  assert.equal(aggregateRows([1], -1), undefined);
  const aggregateOutput = requireValue(
    aggregateRows([1, 4], 2), 'Expected aggregate rows',
  );
  assert.deepEqual(await Array.fromAsync(aggregateOutput), [
    [null, 'a', 10, null, 'x', null, 2n],
    [null, 'a', 10, null, 'y', null, 2n],
    [null, 'b', null, null, 'x', null, 1n],
    [null, 'b', null, null, 'y', null, 1n],
  ]);
  const factorizedMemorySignal = executionSignal(
    undefined,
    resolveLimits({ maxWorkingMemoryBytes: 1_000_000 }),
  );
  assert(factorizedMemorySignal);
  const trackedRows = requireValue(
    aggregateRows([], 2, factorizedMemorySignal),
    'Expected memory tracked aggregate rows',
  );
  assert((await Array.fromAsync(trackedRows)).length > 0);
  const rightDistinct = requireValue(
    aggregateRows([1, 4], 5), 'Expected right distinct rows',
  );
  assert.deepEqual(await Array.fromAsync(rightDistinct), [
    [null, 'a', null, null, 'x', 20, 2n],
    [null, 'a', null, null, 'y', null, 2n],
    [null, 'b', null, null, 'x', 20, 1n],
    [null, 'b', null, null, 'y', null, 1n],
  ]);

  const aggregateGroups = factorizedAggregateGroups(plan);
  assert(aggregateGroups);
  const groupedOutput = requireValue(
    aggregateGroups([1], 2), 'Expected aggregate groups',
  );
  assert.deepEqual(await Array.fromAsync(groupedOutput), [
    {
      row: [null, 'a', null, null, null, null],
      rowCount: 4n,
      distinctCount: 1n,
    },
    {
      row: [null, 'b', null, null, null, null],
      rowCount: 2n,
      distinctCount: 0n,
    },
  ]);
  const ungroupedOutput = requireValue(
    aggregateGroups([], 2), 'Expected global aggregate groups',
  );
  assert.deepEqual(await Array.fromAsync(ungroupedOutput), [{
    row: [null, null, null, null, null, null],
    rowCount: 6n,
    distinctCount: 1n,
  }]);
  const rightDistinctPlan = {
    ...plan,
    right: relation(rightColumns, [[1, 'x', 20], [1, 'y', null]]),
  };
  const rightDistinctGroups = requireValue(
    factorizedAggregateGroups(rightDistinctPlan)?.([1, 4], 5),
    'Expected right distinct groups',
  );
  const rightDistinctGroupOutput = await Array.fromAsync(rightDistinctGroups);
  assert.deepEqual(rightDistinctGroupOutput, [
    {
      row: [null, 'a', null, null, 'x', null],
      rowCount: 2n,
      distinctCount: 1n,
    },
    {
      row: [null, 'a', null, null, 'y', null],
      rowCount: 2n,
      distinctCount: 0n,
    },
    {
      row: [null, 'b', null, null, 'x', null],
      rowCount: 1n,
      distinctCount: 1n,
    },
    {
      row: [null, 'b', null, null, 'y', null],
      rowCount: 1n,
      distinctCount: 0n,
    },
  ]);

  const repeatedAcrossKeys = {
    ...plan,
    left: relation(leftColumns, [[1, 'same', 10], [2, 'same', 10]]),
    right: relation(rightColumns, [[1, 'x', 20], [2, 'y', 21]]),
  };
  const repeatedGroups = requireValue(
    factorizedAggregateGroups(repeatedAcrossKeys)?.([1], 2),
    'Expected merged key groups',
  );
  assert.deepEqual(await Array.fromAsync(repeatedGroups), [
    {
      row: [null, 'same', null, null, null, null],
      rowCount: 2n,
      distinctCount: 1n,
    },
  ]);

  const bulkRows: readonly SqlRow[] = Array.from(
    { length: 1_024 },
    (_value, entity) => [1, 'bulk', entity],
  );
  const bulkPlan = {
    ...plan,
    left: relation(leftColumns, bulkRows, true),
    right: relation(rightColumns, [[1, 'x', 0]]),
  };
  const bulkAggregateRows = factorizedAggregateRows(bulkPlan);
  assert(bulkAggregateRows);
  const signal = new AbortController().signal;
  const bulkAggregateOutput = requireValue(
    bulkAggregateRows([], 2, signal), 'Expected bulk aggregate rows',
  );
  const bulkOutput = await Array.fromAsync(
    bulkAggregateOutput,
  );
  assert.equal(bulkOutput.length, 1_024);
  assert.deepEqual(
    bulkOutput[0], [null, null, 0, null, null, null, 1_024n],
  );
  assert.deepEqual(
    bulkOutput.at(-1), [null, null, 1_023, null, null, null, 0n],
  );

  const streamedRight = relation(
    rightColumns,
    Array.from({ length: 1_024 }, (_value, entity) => [1, 'x', entity]),
  );
  const streamedPlan = { ...bulkPlan, right: streamedRight };
  const streamedRows = requireValue(
    factorizedAggregateRows(streamedPlan)?.([], 2, signal),
    'Expected streamed aggregate rows',
  );
  const streamedOutput = await Array.fromAsync(streamedRows);
  assert.equal(streamedOutput.length, 1_024);
  assert.deepEqual(
    streamedOutput[0], [null, null, 0, null, null, null, 1_048_576n],
  );

  const uniqueGroupsPlan = {
    ...bulkPlan,
    left: relation(
      leftColumns,
      Array.from({ length: 1_024 }, (_value, entity) => [
        1, entity === 0 ? null : String(entity), entity,
      ]),
      true,
    ),
  };
  const uniqueGroups = requireValue(
    factorizedAggregateGroups(uniqueGroupsPlan)?.([1], 2, signal),
    'Expected cooperative group summary',
  );
  const uniqueGroupOutput = await Array.fromAsync(uniqueGroups);
  assert.equal(uniqueGroupOutput.length, 1_024);
  assert.equal(uniqueGroupOutput[0]?.row[1], null);

  const noMatches = {
    ...plan,
    right: relation(rightColumns, [[2, 'other', 1]]),
  };
  const emptyGroups = factorizedAggregateGroups(noMatches);
  assert(emptyGroups);
  const noMatchGroups = requireValue(
    emptyGroups([], 2), 'Expected empty groups',
  );
  assert.deepEqual(await Array.fromAsync(noMatchGroups), [
    {
      row: [null, null, null, null, null, null],
      rowCount: 0n,
      distinctCount: 0n,
    },
  ]);
  const emptyRows = factorizedAggregateRows(noMatches);
  assert(emptyRows);
  const noMatchRows = requireValue(
    emptyRows([], 2), 'Expected empty rows',
  );
  assert.deepEqual(await Array.fromAsync(noMatchRows), []);

  for (const unsupported of [
    { ...plan, keys: [] },
    { ...plan, predicates: [() => true] },
    { ...plan, preserveLeft: true },
    { ...plan, preserveRight: true },
    {
      ...plan,
      named: {
        names: [], pairs: [], columns: [], project: (row: SqlRow) => row,
      },
    },
  ]) {
    assert.equal(factorizedAggregateRows(unsupported), undefined);
    assert.equal(factorizedAggregateGroups(unsupported), undefined);
  }
  const variantColumnPlan = {
    ...plan,
    left: relation(
      [...leftColumns.slice(0, 2), { name: 'entity', type: 'variant' }],
      [],
    ),
  };
  assert.equal(
    factorizedAggregateRows(variantColumnPlan)?.([1], 2), undefined,
  );
  assert.equal(
    factorizedAggregateGroups(variantColumnPlan)?.([1], 2), undefined,
  );
});

test('collects, selects and combines integral inputs without losing exact values', async () => {
  const sql = new SqlSession();
  const source =
    'FROM (VALUES (NULL, -1, NULL), (9007199254740993, 2, ' +
    "'blue'), (3, 3, 'red'),\n" +
    "    (3, 3, 'blue'), (5, NULL, NULL)) t(a, b, label)";
  const result = await sql.query(
    'SELECT bit_and(a), bit_or(a), bit_xor(a), bit_or(b),\n' +
      '    min_by(a,b), max_by(a,b), first(label), ' +
      'first_value(label,true), last_value(label) IGNORE NULLS,\n' +
      '    last(label), any_value(label,true) IS NOT NULL, ' +
      'array_agg(label), collect_set(label), ' +
      'collect_list(DISTINCT label) ' +
      `${source}`,
  );
  assert.deepEqual(result.rows[0]?.slice(0, 8), [
    1n,
    9007199254740999n,
    9007199254740996n,
    -1,
    null,
    3n,
    null,
    'blue',
  ]);
  assert(['red', 'blue'].includes(String(result.rows[0]?.[8])));
  assert.equal(result.rows[0]?.[9], null);
  assert.equal(result.rows[0]?.[10], true);
  for (const [index, expected] of [
    [11, ['blue', 'blue', 'red']],
    [12, ['blue', 'red']],
    [13, ['blue', 'red']],
  ] satisfies [number, string[]][]) {
    const value: SqlValue | undefined = result.rows[0]?.[index];
    assert(value && typeof value === 'object' && value.kind === 'list');
    assert.deepEqual(value.elements.toSorted(), expected);
  }
  assert.deepEqual(
    (
      await sql.query(
        'SELECT bit_and(a), collect_list(label), ' +
          'collect_set(label), min_by(a,b) ' +
          `${source}` +
          ' WHERE false',
      )
    ).rows,
    [[null, list(), list(), null]],
  );
  const precise = await sql.query(
    `SELECT first(TIMESTAMP '2024-01-01 00:00:00.000000001') AS seen`,
  );
  assert.equal(precise.columns[0]?.icebergType, 'timestamp_ns');
  assert.deepEqual(precise.rows, [
    [timestamp('2024-01-01T00:00:00.000000001')],
  ]);
});

test('computes centered statistical moments and regression with pairwise null exclusion', async () => {
  const sql = new SqlSession();
  const result = await sql.query(
    'SELECT variance(x), var_pop(x), stddev(x), stddev_pop(x), ' +
      'covar_pop(x,y),\n' +
      '    covar_samp(x,y), corr(x,y), regr_count(y,x), ' +
      'regr_avgx(y,x), regr_avgy(y,x),\n' +
      '    regr_slope(y,x), regr_intercept(y,x), regr_r2(y,x), ' +
      'regr_sxx(y,x), regr_sxy(y,x), regr_syy(y,x)\n' +
      '    FROM (VALUES (1,2), (2,4), (3,NULL), (NULL,6), (4,8)) ' +
      't(x,y)',
  );
  const expected = [
    5 / 3,
    1.25,
    Math.sqrt(5 / 3),
    Math.sqrt(1.25),
    28 / 9,
    14 / 3,
    1,
    3n,
    7 / 3,
    14 / 3,
    2,
    0,
    1,
    14 / 3,
    28 / 3,
    56 / 3,
  ];
  for (const [i, value] of expected.entries()) {
    if (typeof value === 'bigint') {
      assert.equal(result.rows[0]?.[i], value);
    } else {
      near(result.rows[0]?.[i], value);
    }
  }
  assert.deepEqual(
    (
      await sql.query(
        'SELECT var_pop(x), var_samp(x), stddev_samp(x), covar_pop(x,x), ' +
          'covar_samp(x,x), corr(x,x), regr_slope(x,x)\n' +
          '    FROM (VALUES (1)) t(x)',
      )
    ).rows,
    [[0, null, null, 0, null, null, null]],
  );
  const centered = await sql.query(
    'SELECT var_pop(v), skewness(v), kurtosis(v), ' +
      'regr_r2(5,v), regr_r2(v,5)\n' +
      '    FROM (VALUES (1000000000001), (1000000000002), ' +
      '(1000000000003), (1000000000004)) t(v)',
  );
  near(centered.rows[0]?.[0], 1.25);
  near(centered.rows[0]?.[1], 0);
  near(centered.rows[0]?.[2], -1.36);
  assert.deepEqual(centered.rows[0]?.slice(3), [1, null]);
  assert.deepEqual(
    (await sql.query(
      'SELECT skewness(x), kurtosis(x), regr_intercept(y,x) ' +
        'FROM (VALUES (2,5), (3,5)) t(y,x)',
    )).rows,
    [[null, null, null]],
  );
  for (const scale of ['1e100', '1e-100']) {
    const result = await sql.query(
      `SELECT corr(v, -v) FROM (VALUES (-${scale}), (0e0), (${scale})) t(v)`,
    );
    near(result.rows[0]?.[0], -1);
  }
  await assert.rejects(
    sql.query('SELECT corr(v, 5) FROM (VALUES (1), (2)) t(v)'),
    /Division by zero/,
  );
});

test('merges moving window states in frame order', async () => {
  const sql = new SqlSession();
  const result = await sql.query(
    'SELECT id, collect_list(v) OVER w, collect_set(v) OVER w,\n' +
      '    first_value(v) IGNORE NULLS OVER w, last_value(v) ' +
      'OVER w, var_pop(v) OVER w, skewness(v) OVER w, ' +
      'count(id,v) OVER w\n' +
      '    FROM (VALUES (1,1), (2,NULL), (3,10), (4,5), (5,5)) ' +
      't(id,v)\n' +
      '    WINDOW w AS (ORDER BY id ROWS BETWEEN 2 PRECEDING AND ' +
      'CURRENT ROW) ORDER BY id',
  );
  assert.deepEqual(
    result.rows.map((row) => [row[0], row[1], row[3], row[4], row[7]]),
    [
      [1, list(1), 1, 1, 1n],
      [2, list(1), 1, null, 1n],
      [3, list(1, 10), 1, 10, 2n],
      [4, list(10, 5), 10, 5, 2n],
      [5, list(10, 5, 5), 10, 5, 3n],
    ],
  );
  assert.deepEqual(
    result.rows.map((row) => {
      const value = row[2];
      assert(value && typeof value === 'object' && value.kind === 'list');
      return value.elements.map(Number).toSorted((a, b) => a - b);
    }),
    [[1], [1], [1, 10], [5, 10], [5, 10]],
  );
  near(result.rows[4]?.[5], 50 / 9);
  near(result.rows[4]?.[6], Math.SQRT1_2);
  const whole = await sql.query(
    'SELECT v, skewness(v) OVER () AS skew, kurtosis(v) OVER ' +
      '() AS tails\n' +
      '    FROM (VALUES (-10), (-20), (100), (1000)) t(v) ORDER ' +
      'BY v',
  );
  const grouped = await sql.query(
    'SELECT skewness(v), kurtosis(v) FROM (VALUES (-10), ' +
      '(-20), (100), (1000)) t(v)',
  );
  for (const [, skew, tails] of whole.rows) {
    near(skew, Number(grouped.rows[0]?.[0]));
    near(tails, Number(grouped.rows[0]?.[1]));
  }

  const variance = statisticsKernel('var_pop');
  const emptyVariance = variance.create();
  assert.equal(variance.finish(emptyVariance), null);
  const oneVariance = variance.create();
  variance.add(oneVariance, 3, null);
  assert.equal(variance.merge(emptyVariance, oneVariance), oneVariance);
  assert.equal(variance.merge(oneVariance, emptyVariance), oneVariance);

  const regression = statisticsKernel('regr_avgx');
  const emptyRegression = regression.create();
  assert.equal(regression.finish(emptyRegression), null);
  const firstRegression = regression.create();
  regression.add(firstRegression, 2, 1);
  regression.add(firstRegression, null, 3);
  regression.add(firstRegression, 4, null);
  const secondRegression = regression.create();
  regression.add(secondRegression, 6, 3);
  assert.equal(
    regression.merge(emptyRegression, secondRegression),
    secondRegression,
  );
  assert.equal(
    regression.merge(firstRegression, emptyRegression),
    firstRegression,
  );
  assert.equal(
    regression.finish(regression.merge(firstRegression, secondRegression)),
    2,
  );
});

test('rejects invalid aggregate signatures and window DISTINCT during planning', async () => {
  const sql = new SqlSession();
  await assert.rejects(sql.query('SELECT count_if(1)'), /expects a boolean/);
  await assert.rejects(sql.query('SELECT corr(1)'), /Invalid arguments/);
  await assert.rejects(
    sql.query("SELECT var_pop('text')"),
    /expects numeric/,
  );
  await assert.rejects(
    sql.query('SELECT bit_and(1.1)'),
    /expects an integer/,
  );
  await assert.rejects(
    sql.query('SELECT count(*) FILTER (WHERE 1)'),
    /expects a boolean predicate/,
  );
  await assert.rejects(
    sql.query('SELECT first(v, v > 0) FROM (VALUES (1)) t(v)'),
    /constant boolean/,
  );
  await assert.rejects(
    sql.query('SELECT count(DISTINCT v) OVER () FROM (VALUES (1)) t(v)'),
    /non-DISTINCT/,
  );
});


test('evaluates grouped aggregate filters before reading payload vectors', async () => {
  const columns: readonly IcebergColumn[] = [
    { name: 'k', type: 'integer' },
    { name: 'flag', type: 'boolean' },
    { name: 'v', type: 'integer' },
  ];
  const values: Record<string, readonly SqlValue[]> = {
    k: [1, 1, 2, 2], flag: [false, true, null, true], v: [100, 3, 200, 7],
  };
  const reads: number[] = [];
  const db = new SqlSession(
    { limits: { maxWorkingMemoryBytes: 1_000_000 } }).register('t', {
    columns,
    async *scan({ columns: requested }) {
      yield {
        rowCount: 4,
        vectors: requested.map(({ name }) => ({
          get(index: number) {
            if (name === 'v') {reads.push(index);}
            return values[name]?.[index] ?? null;
          },
        })),
      };
    },
  });
  const result = await db.query(
    'SELECT k, COUNT(*) FILTER (WHERE flag), SUM(v) FILTER (WHERE flag) ' +
    'FROM t GROUP BY k ORDER BY k',
  );
  assert.deepEqual(result.rows, [[1, 1n, 3n], [2, 1n, 7n]]);
  assert.deepEqual(reads, [1, 3]);
});

test('evaluates computed grouping keys from shared column reads', async () => {
  const reads: number[] = [];
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes: 1_000_000 } })
    .register('t', {
      columns: [{ name: 'id', type: 'integer' }],
      async *scan() {
        yield {
          rowCount: 8,
          vectors:
            [{ get(index: number) { reads.push(index); return index; } }],
        };
      },
    });
  const result = await db.query(
    'SELECT id % 3 AS a, id % 2 AS b, count(*) FROM t ' +
    'GROUP BY id % 3, id % 2 ORDER BY a, b',
  );
  assert.deepEqual(result.rows, [
    [0, 0, 2n], [0, 1, 1n], [1, 0, 1n], [1, 1, 2n], [2, 0, 1n], [2, 1, 1n],
  ]);
  assert.deepEqual(reads, [0, 1, 2, 3, 4, 5, 6, 7]);
});

test('small scans can merge partial sums without key cardinality statistics', async () => {
  const fields: readonly IcebergField[] = [
    { name: 'id', type: 'int' },
    { name: 'amount', type: 'decimal(16,2)' },
  ];
  let runs = 0;
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes: null } })
    .register('t', icebergSource({
      schema: { fields },
      exactColumnPredicates: true,
      scanColumns() { assert.fail('Expected partitioned execution'); },
      async runLocalColumnPartitions<T>(
        _request: IcebergScanOptions, program: URL, input: unknown,
      ): Promise<readonly T[]> {
        runs++;
        const run = await loadPartitionProgram<T>(program);
        async function* part(amount: number) {
          yield { rowCount: 2,
            columns: { id: [1, 2], amount: [BigInt(amount), null] } };
        }
        return [await run(part(10), input), await run(part(20), input)];
      },
    }, { fields, estimatedRows: 4 }));
  const result = await db.query(
    'SELECT id, SUM(amount) FROM t GROUP BY id ORDER BY id'
  );
  assert.deepEqual(result.rows, [[1, decimal('0.30')], [2, null]]);
  assert.equal(runs, 1);
});
