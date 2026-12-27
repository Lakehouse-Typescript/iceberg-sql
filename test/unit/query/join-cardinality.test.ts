import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type IcebergColumn, SqlSession, isSqlError, memorySource,
} from '../../../src/index.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import { joinRelations } from '../../../src/query/join/join-relation.ts';
import type { Expr } from '../../../src/parser/ast.ts';
import { executionSignal } from '../../../src/runtime/working-memory.ts';
import { resolveLimits } from '../../../src/runtime/limits.ts';
import { decimal } from '../../../src/values/values.ts';

function sqlCode(error: unknown) {
  if (!isSqlError(error)) {throw error;}
  return error.sqlCode;
}

function source(name: string, keys: readonly (number | bigint | null)[]) {
  const columns: Relation['columns'] = [{
    name: 'id', qualifier: name,
    type: keys.some((key) => typeof key === 'bigint') ? 'bigint' : 'integer',
  }];
  const result: Relation = {
    columns,
    plan: { operator: 'Scan' },
    async *rows() {
      for (const key of keys) {
        yield [key];
      }
    },
    async *columnBatches() {
      yield {
        rowCount: keys.length,
        vectors: [{ get: (row) => keys[row] ?? null }],
      };
    },
  };
  return result;
}

const equality: Expr = {
  type: 'binary', op: '=',
  left: { type: 'ref', name: 'id', table: { name: 'a' } },
  right: { type: 'ref', name: 'id', table: { name: 'b' } },
};

test('counts equijoins with duplicate, null and large integer keys', async () => {
  for (const keys of [
    [1, 1, 2, null],
    [1n, 1n, 9007199254740993n, null],
    [],
  ]) {
    const joined = joinRelations(
      source('a', keys), source('b', keys), 'INNER JOIN', [equality], [],
    );
    assert(joined.countRows);
    const signal = new AbortController().signal;
    const rows = await Array.fromAsync(joined.rows(signal));
    assert.equal(await joined.countRows(signal), BigInt(rows.length));
  }
});

test('keeps residual filters and outer joins on the full join path', async () => {
  const a = source('a', [1, 2]);
  const b = source('b', [1, 3]);
  const joined = joinRelations(a, b, 'LEFT JOIN', [equality], []);
  assert.equal(joined.countRows, undefined);
  const session = new SqlSession()
    .register('a', memorySource([{ name: 'id', type: 'integer' }], [[1], [2]]))
    .register('b', memorySource([{ name: 'id', type: 'integer' }], [[1], [2]]));
  const result = await session.query(
    'SELECT COUNT(*) FROM a JOIN b ON a.id = b.id WHERE a.id > 1',
  );
  assert.deepEqual(result.rows, [[1n]]);
});

test('aborts an equijoin count even when the inputs are empty', async () => {
  const joined = joinRelations(
    source('a', []), source('b', []), 'INNER JOIN', [equality], [],
  );
  assert(joined.countRows);
  const controller = new AbortController();
  controller.abort(new Error('Stopped'));
  await assert.rejects(joined.countRows(controller.signal), /Stopped/);
});

test('counts composite equijoins with duplicates and nulls', async () => {
  const columns: IcebergColumn[] = [
    { name: 'k', type: 'integer' },
    { name: 'tag', type: 'string' },
  ];
  const db = new SqlSession()
    .register('a', memorySource(columns,
      [[1, 'x'], [1, 'x'], [1, 'y'], [null, 'x'], [2, null]]))
    .register('b', memorySource(columns,
      [[1, 'x'], [1, 'x'], [1, 'y'], [null, 'x'], [2, null]]));
  const query = 'FROM a JOIN b ON a.k = b.k AND a.tag = b.tag';
  assert.deepEqual((await db.query('SELECT COUNT(*) ' + query)).rows, [[5n]]);
  assert.deepEqual((await db.query('SELECT a.k ' + query)).rows,
    [[1], [1], [1], [1], [1]]);
});

test('reduces integer sums with join multiplicities', async () => {
  const columns: IcebergColumn[] = [
    { name: 'k', type: 'integer' },
    { name: 'v', type: 'bigint' },
  ];
  for (const left of [
    [[1, 7n], [1, null], [2, -3n], [null, 9n]],
    [[1, 9223372036854775807n], [1, 1n]],
    [[1, null]], [],
  ]) {
    const db = new SqlSession()
      .register('a', memorySource(columns, left))
      .register('b', memorySource(columns, [[1, 2n], [1, 3n], [2, null]]));
    for (const side of ['a', 'b']) {
      const from = ' FROM a JOIN b ON a.k = b.k';
      const actual =
        await db.query('SELECT COUNT(*), SUM(' + side + '.v)' + from)
        .then(result => result.rows, sqlCode);
      const reference =
        await db.query('SELECT COUNT(*), SUM(' + side + '.v + 0)' + from)
        .then(result => result.rows, sqlCode);
      assert.deepEqual(actual, reference);
    }
  }
});

test('spills integer join totals when the count index exceeds memory', async () => {
  const keys = Array.from({ length: 500 }, (_, index) => index * 256);
  const joined = joinRelations(source('a', keys), source('b', keys),
    'INNER JOIN', [equality], []);
  assert(joined.numericJoinTotals);
  const signal = executionSignal(undefined, {
    ...resolveLimits(undefined), maxWorkingMemoryBytes: 8192,
  });
  assert.deepEqual(await joined.numericJoinTotals(0, signal),
    { count: 500n, sum: 31936000n });
});

test('spills count-only joins without materializing joined rows', async () => {
  const keys = Array.from({ length: 500 }, (_, index) => (index % 250) * 256);
  const a = source('a', keys);
  const b = source('b', keys);
  const scans = [0, 0];
  for (const [index, input] of [a, b].entries()) {
    const columns = input.columnBatches;
    assert(columns);
    input.columnBatches = async function* (signal) {
      scans[index] = (scans[index] ?? 0) + 1;
      yield* columns.call(input, signal);
    };
    input.rows =
      function () { throw new Error('Unexpected row materialization'); };
  }
  const joined = joinRelations(a, b, 'INNER JOIN', [equality], []);
  assert(joined.countRows);
  const signal = executionSignal(undefined, {
    ...resolveLimits(undefined), maxWorkingMemoryBytes: 8192,
  });
  assert.equal(await joined.countRows(signal), 1000n);
  assert.deepEqual(scans, [1, 1]);
});

test('reduces decimal sums over duplicate joins with exact scales', async () => {
  const columns: IcebergColumn[] = [
    { name: 'k', type: 'integer' },
    { name: 'v', type: 'decimal', icebergType: 'decimal(8,2)' },
  ];
  const db = new SqlSession()
    .register('a', memorySource(columns,
      [[1, decimal('1.20')], [1, decimal('-0.5')], [2, null]]))
    .register('b', memorySource(columns,
      [[1, decimal('2.00')], [1, decimal('3.00')], [2, null]]));
  const from = ' FROM a JOIN b ON a.k = b.k';
  for (const side of ['a', 'b']) {
    for (const prefix of ['', 'COUNT(*), ']) {
      const actual = await db.query(
        'SELECT ' + prefix + 'SUM(' + side + '.v)' + from
      );
      const reference = await db.query('SELECT ' + prefix +
        'SUM(CASE WHEN true THEN ' + side +
          '.v ELSE ' + side + '.v END)' + from);
      assert.deepEqual(actual.rows, reference.rows);
    }
  }
  assert.deepEqual((await db.query('SELECT COUNT(*), SUM(a.v)' + from)).rows,
    [[5n, decimal('1.40')]]);
});

test('decimal join totals decline uncertain scales and precision overflow', async () => {
  function input(name: string,
    values: readonly ReturnType<typeof decimal>[]): Relation {
    return {
      columns: [
        { name: 'id', qualifier: name, type: 'integer' },
        { name: 'v', qualifier: name, type: 'decimal',
          icebergType: 'decimal(8,2)' },
      ],
      plan: { operator: 'Scan' },
      rows() { throw new Error('Unexpected row materialization'); },
      async *columnBatches() {
        yield { rowCount: values.length, vectors: [
          { get: () => 1 },
          { get: row => {
            const value = values[row];
            assert(value);
            return value;
          } },
        ] };
      },
    };
  }
  const joined = joinRelations(input('a', [decimal('1.20'), decimal('2.00')]),
    input('b', [decimal('0.00'), decimal('0.00')]),
      'INNER JOIN', [equality], []);
  assert(joined.numericJoinTotals);
  assert.deepEqual(await joined.numericJoinTotals(1,
    undefined, { scale: 2, maxAbsoluteSum: 9999n }),
    { count: 4n, sum: 640n });
  assert.equal(await joined.numericJoinTotals(1,
    undefined, { scale: 2, maxAbsoluteSum: 639n }),
    undefined);
  const finer = joinRelations(input('a', [decimal('1.234')]),
    input('b', [decimal('0')]),
    'INNER JOIN', [equality], []);
  assert(finer.numericJoinTotals);
  assert.equal(await finer.numericJoinTotals(1,
    undefined, { scale: 2, maxAbsoluteSum: 9999n }),
    undefined);
});

test('decimal join sums preserve intermediate overflow errors', async () => {
  const columns: IcebergColumn[] = [
    { name: 'k', type: 'integer' },
    { name: 'v', type: 'decimal', icebergType: 'decimal(38,0)' },
  ];
  const db = new SqlSession()
    .register('a', memorySource(columns, [
      [1, decimal('9'.repeat(38))], [1, decimal('1')], [1, decimal('-1')],
    ]))
    .register('b', memorySource(columns, [[1, null]]));
  const from = ' FROM a JOIN b ON a.k = b.k';
  const result = async (expr: string) =>
    db.query('SELECT SUM(' + expr + ')' + from)
    .then(value => value.rows, sqlCode);
  assert.equal(await result('a.v'), 'NUMERIC_OUT_OF_RANGE');
  assert.deepEqual(await result('a.v'),
    await result('CASE WHEN true THEN a.v ELSE a.v END'));
});

test('decimal join totals use advertised coefficient vectors', async () => {
  function input(name: string, coefficient: bigint): Relation {
    return {
      columns: [
        { name: 'id', qualifier: name, type: 'integer' },
        { name: 'v', qualifier: name, type: 'decimal',
          icebergType: 'decimal(8,2)' },
      ],
      exposesDecimalCoefficients: true,
      plan: { operator: 'Scan' },
      rows() { throw new Error('Unexpected row materialization'); },
      async *columnBatches() {
        yield { rowCount: 1, vectors: [
          { get: () => 1 },
          { get: () =>
            { throw new Error('Unexpected decimal materialization'); },
            decimalCoefficient: () => coefficient },
        ] };
      },
    };
  }
  const joined = joinRelations(input('a', 120n),
    input('b', 250n), 'INNER JOIN', [equality], []);
  assert(joined.numericJoinTotals);
  assert.deepEqual(await joined.numericJoinTotals(1,
    undefined, { scale: 2, maxAbsoluteSum: 9999n }),
    { count: 1n, sum: 120n });
});

test('groups join counts from input summaries on both sides', async () => {
  const columns: IcebergColumn[] = [
    { name: 'k', type: 'integer' },
    { name: 'g', type: 'string' },
  ];
  const db = new SqlSession()
    .register('a', memorySource(columns,
      [[1, 'x'], [1, 'x'], [1, null], [2, 'x'], [null, 'z']]))
    .register('b', memorySource(columns,
      [[1, 'p'], [1, 'p'], [1, 'q'], [2, 'p'], [null, 'r']]));
  const from =
    ' FROM a JOIN b ON a.k = b.k GROUP BY a.g, b.g ORDER BY a.g, b.g';
  const actual = await db.query('SELECT a.g, b.g, COUNT(*)' + from);
  const reference = await db.query('SELECT a.g, b.g, COUNT(1)' + from);
  assert.deepEqual(actual.rows, reference.rows);
  assert.deepEqual(
    (await db.query('SELECT a.g, b.g, COUNT(*) FROM a JOIN b ON a.k = b.k ' +
    'WHERE a.k = 2 GROUP BY a.g, b.g')).rows, [['x', 'p', 1n]]);
});

test('grouped count summaries do not materialize join rows', async () => {
  const a = source('a', [1, 1, 2, null]);
  const b = source('b', [1, 1, 1, 2, null]);
  for (const input of [a, b]) {
    input.rows =
      function () { throw new Error('Unexpected row materialization'); };
  }
  const joined = joinRelations(a, b, 'INNER JOIN', [equality], []);
  assert(joined.factorizedCountGroups);
  const groups = joined.factorizedCountGroups([0]);
  assert(groups);
  const result = await Array.fromAsync(groups);
  assert.deepEqual(result.map(({ row, rowCount }) => [row[0], rowCount]),
    [[1, 6n], [2, 1n]]);
});

test('reduces grouped numeric sums over joins on either side', async () => {
  const columns: IcebergColumn[] = [
    { name: 'k', type: 'integer' },
    { name: 'g', type: 'string' },
    { name: 'v', type: 'decimal', icebergType: 'decimal(8,2)' },
    { name: 'n', type: 'bigint' },
  ];
  const db = new SqlSession()
    .register('a', memorySource(columns, [
      [1, 'x', decimal('1.20'), 2n], [1, 'x', decimal('-0.5'), null],
      [1, null, null, 4n], [2, 'x', decimal('2.00'), -3n],
    ]))
    .register('b', memorySource(columns, [
      [1, 'p', decimal('2.00'), 3n], [1, 'p', decimal('3.00'), -1n],
      [2, 'q', null, 2n],
    ]));
  const from =
    ' FROM a JOIN b ON a.k = b.k GROUP BY a.g, b.g ORDER BY a.g, b.g';
  for (const column of ['a.v', 'b.v', 'a.n', 'b.n']) {
    for (const prefix of ['', 'COUNT(*), ']) {
      const actual = await db.query(
        'SELECT a.g, b.g, ' + prefix + 'SUM(' + column + ')' + from
      );
      const reference = await db.query('SELECT a.g, b.g, ' +
        (prefix ? 'COUNT(1), ' : '') +
        'SUM(CASE WHEN true THEN ' + column +
          ' ELSE ' + column + ' END)' + from);
      assert.deepEqual(actual.rows, reference.rows);
    }
  }
  const groupedValue = ' FROM a JOIN b ON a.k = b.k GROUP BY a.n ORDER BY a.n';
  assert.deepEqual((await db.query('SELECT a.n, SUM(a.n)' + groupedValue)).rows,
    (await db.query('SELECT a.n, SUM(CASE WHEN true THEN a.n ELSE a.n END)' +
      groupedValue)).rows);
});

test('grouped numeric summaries preserve overflow through fallback', async () => {
  const columns: IcebergColumn[] = [
    { name: 'k', type: 'integer' },
    { name: 'v', type: 'decimal', icebergType: 'decimal(38,0)' },
  ];
  const db = new SqlSession()
    .register('a', memorySource(columns, [
      [1, decimal('9'.repeat(38))], [1, decimal('1')], [1, decimal('-1')],
    ]))
    .register('b', memorySource(columns, [[1, null]]));
  const query = (value: string) => db.query('SELECT a.k, SUM(' + value +
    ') FROM a JOIN b ON a.k = b.k GROUP BY a.k')
    .then(result => result.rows, sqlCode);
  assert.equal(await query('a.v'), 'NUMERIC_OUT_OF_RANGE');
  assert.deepEqual(await query('a.v'),
    await query('CASE WHEN true THEN a.v ELSE a.v END'));
});

test('grouped numeric summaries combine values before matching groups', async () => {
  const a = source('a', [1, 1, 1, 2]);
  const b = source('b', [1, 1, 2]);
  for (const input of [a, b]) {
    input.rows =
      function () { throw new Error('Unexpected row materialization'); };
  }
  const joined = joinRelations(a, b, 'INNER JOIN', [equality], []);
  assert(joined.factorizedNumericGroups);
  const signal = executionSignal(undefined, resolveLimits(undefined));
  const groups = joined.factorizedNumericGroups([1], 0, undefined, signal);
  assert(groups);
  const results = await Array.fromAsync(groups);
  assert.deepEqual(results.map(({ row, rowCount,
    sum }) => [row[1], rowCount, sum]),
    [[1, 6n, 6n], [2, 1n, 2n]]);
});
