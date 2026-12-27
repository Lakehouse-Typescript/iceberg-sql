import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Column } from '../../../src/index.ts';
import type { PartitionAggregation } from 'spark-typescript/execution';
import { SqlSession, memorySource } from '../../../src/index.ts';
import type { ScanRequest } from '../../../src/table-source/source.ts';

test('binds aggregate filters for partition execution', async () => {
  const columns: Column[] = [
    { name: 'n', type: 'integer' },
    { name: 'active', type: 'boolean' },
    { name: 'label', type: 'string' },
  ];
  let captured: PartitionAggregation | undefined;
  let names: string[] = [];
  const source = {
    ...memorySource(columns,
      [[1, true, 'x'], [2, null, 'y'], [3, false, null]]),
    aggregatePartitions(request: ScanRequest, plan: PartitionAggregation) {
      names = request.columns.map(column => column.name);
      captured = plan;
      return undefined;
    },
  };
  const db = new SqlSession().register('t', source);
  const result = await db.query(
    "SELECT COUNT(*) FILTER (WHERE active IS NOT FALSE AND n >= 2), " +
    "SUM(n) FILTER (WHERE label = 'x' OR active IS NULL) FROM t",
  );
  assert.deepEqual(result.rows, [[1n, 3n]]);
  assert(captured);
  const slot = (name: string) => names.indexOf(name);
  assert.deepEqual(captured.calls.map(call => call.filter), [
    { kind: 'and',
      left: { kind: 'truth', child: { kind: 'boolean', slot: slot('active') },
        value: false, negated: true },
      right: { kind: 'compare', slot: slot('n'), op: '>=', value: 2n } },
    { kind: 'or',
      left: { kind: 'equal', slot: slot('label'), value: 'x', negated: false },
      right: { kind: 'null', slot: slot('active'), negated: false } },
  ]);
  captured = undefined;
  await db.query('SELECT COUNT(*) FILTER (WHERE n + 1 > 2) FROM t');
  assert.equal(captured, undefined);
});

test('binds integer arithmetic in partition aggregates', async () => {
  const columns: Column[] = [{ name: 'n', type: 'integer' }];
  let captured: PartitionAggregation | undefined;
  const source = {
    ...memorySource(columns, [[1], [2], [null]]),
    aggregatePartitions(_request: ScanRequest, plan: PartitionAggregation) {
      captured = plan;
      return undefined;
    },
  };
  const db = new SqlSession().register('t', source);
  assert.deepEqual((await db.query(
    'SELECT SUM(n * 2), COUNT(n - 1) FROM t',
  )).rows, [[6n, 2n]]);
  assert(captured);
  assert.deepEqual(captured.calls.map(call => call.expression?.kind),
    ['binary', 'binary']);
  captured = undefined;
  await db.query('SELECT SUM(n / 2) FROM t');
  assert.equal(captured, undefined);
});

test('binds supported WHERE predicates only for capable sources', async () => {
  const columns: Column[] = [{ name: 'n', type: 'integer' }];
  let captured: PartitionAggregation | undefined;
  const base = memorySource(columns, [[1], [2], [3]]);
  const source = {
    ...base,
    supportsPartitionFilter: true,
    aggregatePartitions(_request: ScanRequest, plan: PartitionAggregation) {
      captured = plan;
      return undefined;
    },
  };
  const db = new SqlSession().register('t', source);
  assert.deepEqual((await db.query('SELECT SUM(n) FROM t WHERE n >= 2')).rows,
    [[5n]]);
  assert(captured);
  assert.deepEqual(captured.filter,
    { kind: 'compare', slot: 0, op: '>=', value: 2n });
  captured = undefined;
  await db.query('SELECT SUM(n) FROM t WHERE n + 1 > 2');
  assert.equal(captured, undefined);
  const legacy = new SqlSession().register('t',
    { ...source, supportsPartitionFilter: false });
  await legacy.query('SELECT SUM(n) FROM t WHERE n >= 2');
  assert.equal(captured, undefined);
});
