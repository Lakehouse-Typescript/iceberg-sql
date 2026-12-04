import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  ColumnAggregateTotal, PreparedColumnTotals,
} from '../../../src/query/aggregate/column-aggregate-operations.ts';
import {
  groupCount,
  groupOperations,
  incrementRows,
  smallAmount,
} from '../../../src/query/aggregate/column-aggregate-operations.ts';
import type {
  ColumnGroup,
} from '../../../src/query/aggregate/column-groups.ts';
import type { ColumnVector } from '../../../src/table-source/source.ts';
import type { SqlValue } from '../../../src/values/values.ts';

type CoefficientReader = (
  vectors: readonly ColumnVector[],
  row: number,
) => number | bigint | null;

function total(
  read: CoefficientReader,
  options: Partial<Omit<ColumnAggregateTotal, 'scale' | 'read'>> = {},
): ColumnAggregateTotal {
  const bind: ColumnAggregateTotal['bind'] = options.bind ??
    ((vectors) => (row) => read(vectors, row));
  return {
    scale: 0,
    count: false,
    read,
    ...options,
    bind,
  };
}

function vector(values: readonly SqlValue[]): ColumnVector {
  return { get: (index) => values[index] ?? null };
}

function coefficientAt(
  vectors: readonly ColumnVector[],
  row: number,
): number | bigint | null {
  const value = vectors[0]?.get(row);
  return typeof value === 'number' || typeof value === 'bigint'
    ? value
    : null;
}

function sum(group: ColumnGroup, index: number): bigint {
  return BigInt(group.totals[index] ?? 0n) + BigInt(smallAmount(group, index));
}

function prepared(
  totals: ColumnAggregateTotal[],
  countRows = false,
): PreparedColumnTotals {
  const output = totals.map((_, index) =>
    (group: ColumnGroup): SqlValue => sum(group, index)
  );
  return { totals, output, countRows };
}

test('tracks row counts, promotes exact counts, and finishes empty totals', () => {
  const operations = groupOperations({
    totals: [], output: [], countRows: true,
  }, false);
  const group = operations.create(['example']);
  incrementRows(group);
  assert.equal(group.rows, 1);
  group.rows = Number.MAX_SAFE_INTEGER;
  incrementRows(group);
  assert.equal(group.rows, BigInt(Number.MAX_SAFE_INTEGER) + 1n);
  incrementRows(group);
  assert.equal(group.rows, BigInt(Number.MAX_SAFE_INTEGER) + 2n);

  operations.addBatchRows?.(group, 2);
  assert.equal(group.rows, BigInt(Number.MAX_SAFE_INTEGER) + 4n);
  assert.equal(operations.bindBatch, undefined);
  assert.equal(operations.bindUngroupedBatch, undefined);
  assert.deepEqual(Array.from(operations.finish([group])), [['example']]);
  assert.throws(() => smallAmount(group, 0), /Missing small decimal total/);
  assert.throws(() => groupCount(group, 0), /Missing column aggregate count/);
});

test('adds grouped rows, skips NULL values, and rebinds changed vectors', () => {
  const reads: number[] = [];
  const aggregate = total((vectors, row) => {
    reads.push(row);
    return coefficientAt(vectors, row);
  }, { count: true });
  const operations = groupOperations(prepared([aggregate], true), true);
  const group = operations.create(['group']);
  const first = [vector([2, null])];
  const second = [vector([4])];

  operations.add(group, first, 0);
  operations.add(group, first, 1);
  operations.add(group, second, 0);

  assert.equal(group.rows, 3);
  assert.equal(sum(group, 0), 6n);
  assert.equal(groupCount(group, 0), 2n);
  assert.deepEqual(reads, [0, 1, 0]);
});

test('uses bound grouped batches and the fast numeric accumulation path', () => {
  let bindings = 0;
  const aggregate = total(coefficientAt, {
    count: true,
    fastNumberSum: true,
    bind(vectors) {
      bindings++;
      return (row) => coefficientAt(vectors, row);
    },
  });
  const operations = groupOperations(prepared([aggregate], true), true);
  const group = operations.create([]);
  const vectors = [vector([2, 3, null, 4])];
  const addRows = operations.bindBatch?.(vectors);
  assert(addRows);
  for (let row = 0; row < 4; row++) {
    addRows(group, row);
  }

  assert.equal(bindings, 1);
  assert.equal(group.rows, 4);
  assert.equal(sum(group, 0), 9n);
  assert.equal(groupCount(group, 0), 3n);
});

test('adds safe values through the direct fast numeric path', () => {
  const aggregate = total(coefficientAt, { fastNumberSum: true });
  const operations = groupOperations(prepared([aggregate]), true);
  const group = operations.create([]);
  const vectors = [vector([2, 3])];

  operations.add(group, vectors, 0);
  operations.add(group, vectors, 1);

  assert.equal(sum(group, 0), 5n);
});

test('batches ungrouped totals while preserving counts and wide integers', () => {
  const smallTotal = total((vectors, row) => {
    const value = vectors[0]?.get(row);
    return typeof value === 'number' ? value : null;
  }, { count: true });
  const wideTotal = total((vectors, row) => {
    const value = vectors[1]?.get(row);
    return typeof value === 'bigint' || typeof value === 'number'
      ? value
      : null;
  });
  const wideNumberTotal = total((vectors, row) => {
    const value = vectors[2]?.get(row);
    return typeof value === 'number' ? value : null;
  });
  const operations = groupOperations(
    prepared([smallTotal, wideTotal, wideNumberTotal], true),
    false,
  );
  const group = operations.create([]);
  const vectors = [
    vector([1, null, 2, 3]),
    vector([9007199254740993n, 1, null, 2n]),
    vector([9007199254740991, 1, null, 2]),
  ];

  operations.addBatchRows?.(group, 4);
  const addRows = operations.bindUngroupedBatch?.(vectors);
  assert(addRows);
  addRows(group, 4);

  assert.equal(group.rows, 4);
  assert.equal(sum(group, 0), 6n);
  assert.equal(groupCount(group, 0), 3n);
  assert.equal(sum(group, 1), 9007199254740996n);
  assert.equal(sum(group, 2), 9007199254740994n);
});

test('checks decimal limits for number and bigint coefficients', () => {
  const decimalTotal = total(coefficientAt, {
    sumType: { precision: 3, scale: 0 },
    sumLimit: 1000n,
    sumNumberLimit: 1000,
  });
  const operations = groupOperations(prepared([decimalTotal]), true);
  const group = operations.create([]);
  const vectors = [vector([999, 1])];
  operations.add(group, vectors, 0);
  assert.throws(() => operations.add(group, vectors, 1), {
    sqlCode: 'NUMERIC_OUT_OF_RANGE',
  });

  const exactTotal = total(coefficientAt, {
    sumType: { precision: 3, scale: 0 },
    sumLimit: 1000n,
    sumNumberLimit: 1000,
  });
  const exactOperations = groupOperations(prepared([exactTotal]), true);
  const exactGroup = exactOperations.create([]);
  const exactVectors = [vector([999n, 1n])];
  exactOperations.add(exactGroup, exactVectors, 0);
  assert.throws(() => exactOperations.add(exactGroup, exactVectors, 1), {
    sqlCode: 'NUMERIC_OUT_OF_RANGE',
  });

  const wideNumberTotal = total(coefficientAt, {
    sumType: { precision: 15, scale: 0 },
    sumLimit: 9007199254740992n,
    sumNumberLimit: 9007199254740992,
  });
  const wideNumberOperations = groupOperations(
    prepared([wideNumberTotal]), true,
  );
  const wideNumberGroup = wideNumberOperations.create([]);
  const wideNumberVectors = [vector([Number.MAX_SAFE_INTEGER, 1])];
  wideNumberOperations.add(wideNumberGroup, wideNumberVectors, 0);
  assert.throws(
    () => wideNumberOperations.add(wideNumberGroup, wideNumberVectors, 1),
    { sqlCode: 'NUMERIC_OUT_OF_RANGE' },
  );
});

test('preserves safe and wide numeric sums and merges groups exactly', () => {
  const aggregate = total(coefficientAt, {
    count: true,
    sumType: { precision: 20, scale: 0 },
    sumLimit: 100000000000000000000n,
    sumNumberLimit: 1e20,
    fastNumberSum: true,
  });
  const mergeOutput = [
    (group: ColumnGroup) => sum(group, 0),
    (group: ColumnGroup) => groupCount(group, 0),
    (group: ColumnGroup) => BigInt(group.rows),
  ];
  const operations = groupOperations({
    totals: [aggregate], output: mergeOutput, countRows: true,
  }, true);
  const target = operations.create(['same']);
  const source = operations.create(['same']);
  const targetVectors = [vector([9007199254740991, 1, 3])];
  const sourceVectors = [vector([4])];

  operations.add(target, targetVectors, 0);
  operations.add(target, targetVectors, 1);
  operations.add(target, targetVectors, 2);
  operations.add(source, sourceVectors, 0);
  operations.mergeGroup(target, source);

  assert.equal(sum(target, 0), 9007199254740999n);
  assert.equal(groupCount(target, 0), 4n);
  assert.equal(target.rows, 4);
  assert.deepEqual(operations.finishGroup(target), [
    'same', 9007199254740999n, 4n, 4n,
  ]);
  assert.deepEqual(Array.from(operations.finish([target])), [
    ['same', 9007199254740999n, 4n, 4n],
  ]);
});

test('rejects decimal overflow while merging partial groups', () => {
  const aggregate = total(coefficientAt, {
    sumType: { precision: 3, scale: 0 },
    sumLimit: 1000n,
    sumNumberLimit: 1000,
  });
  const operations = groupOperations(prepared([aggregate]), true);
  const target = operations.create([]);
  const source = operations.create([]);
  operations.add(target, [vector([600])], 0);
  operations.add(source, [vector([400])], 0);

  assert.throws(() => operations.mergeGroup(target, source), {
    sqlCode: 'NUMERIC_OUT_OF_RANGE',
  });
});
