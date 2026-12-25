import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import type {
  Relation,
  RuntimeFilter,
} from '../../../src/query-plan/plan.ts';
import type {
  BuildIndex,
  JoinEntry,
  JoinInputPlan,
} from '../../../src/query/join/join-execution.ts';
import {
  addBuildFilters,
  columnProbeKey,
  filteredSize,
  propagatedFilters,
} from '../../../src/query/join/join-runtime-filter.ts';
import type { HashKey, SqlRow } from '../../../src/values/values.ts';

function noRows(): AsyncIterable<SqlRow, unknown, unknown> {
  return (async function* (): AsyncGenerator<SqlRow, void, unknown> {})();
}

function relation(
  columns: readonly ScopeColumn[],
  options: {
    operator?: string;
    estimatedRows?: number;
    supportsRuntimeFilter?: boolean;
    columnBatches?: boolean;
  } = {},
): Relation {
  return {
    columns,
    plan: { operator: options.operator ?? 'Scan' },
    rows: noRows,
    ...(options.estimatedRows === undefined
      ? {}
      : { estimatedRows: options.estimatedRows }),
    ...(options.supportsRuntimeFilter === undefined
      ? {}
      : { supportsRuntimeFilter: options.supportsRuntimeFilter }),
    ...(options.columnBatches && {
      async *columnBatches() {},
    }),
  };
}

function input(
  build: Relation,
  probe: Relation,
  buildKeys: readonly number[] = [0],
  probeKeys: readonly number[] = [0],
  overrides: Partial<JoinInputPlan> = {},
): JoinInputPlan {
  return {
    buildRight: false,
    build,
    probe,
    buildKeys,
    probeKeys,
    buildKeyExpressions: undefined,
    probeKeyExpressions: undefined,
    countBuildKeys: false,
    buildFilters: [],
    probeFilters: [],
    keepBuild: false,
    keepProbe: false,
    combine: (probeRow, buildRow) => buildRow.concat(probeRow),
    ...overrides,
  };
}

function entry(row: SqlRow) {
  return { row };
}

test('propagates filters across matching keys and retains the smallest filter', () => {
  const left = relation([
    { name: 'id', type: 'integer' },
    { name: 'label', type: 'string' },
    { name: 'tenant', type: 'bigint' },
  ]);
  const right = relation([
    { name: 'id', type: 'integer' },
    { name: 'label', type: 'integer' },
    { name: 'tenant', type: 'bigint' },
  ]);

  assert.deepEqual(
    propagatedFilters(left, right, [[0, 0], [1, 1], [2, 2]], undefined, [
      { column: 0, values: [1, 2, 3] },
      { column: 0, values: [2] },
      { column: 1, values: [9] },
      { column: 5, values: [7, 8] },
      { column: 4, values: [5] },
    ]),
    {
      leftFilters: [
        { column: 0, values: [2] },
        { column: 1, values: [9] },
        { column: 2, values: [7, 8] },
      ],
      rightFilters: [
        { column: 0, values: [2] },
        { column: 2, values: [7, 8] },
        { column: 1, values: [5] },
      ],
    },
  );

  assert.deepEqual(
    propagatedFilters(left, right, [[0, 1]], [4], [
      { column: 0, values: [4] },
    ]),
    {
      leftFilters: [{ column: 0, values: [4] }],
      rightFilters: [{ column: 1, values: [4] }],
    },
  );
  assert.deepEqual(
    propagatedFilters(left, right, [], undefined, undefined),
    { leftFilters: [], rightFilters: [] },
  );
});

test('estimates filtered relation sizes from distinct keys and support flags', () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer', distinctValues: 100 },
    { name: 'no_stats', type: 'integer', distinctValues: 0 },
  ];
  const supported = relation(columns, {
    estimatedRows: 1000,
    supportsRuntimeFilter: true,
  });

  assert.equal(
    filteredSize(supported, [{ column: 0, values: [1, 2, 3, 4, 5] }]),
    50,
  );
  assert.equal(
    filteredSize(supported, [{
      column: 0, values: Array.from({ length: 200 }, () => 1),
    }]),
    1000,
  );
  assert.equal(filteredSize(supported, [{ column: 1, values: [1] }]), 1000);
  assert.equal(filteredSize(relation(columns, { estimatedRows: 25 }), []), 25);
  assert.equal(filteredSize(relation(columns), []), 100_000);
});

test('selects column probe keys only for eligible narrow integer scans', () => {
  const integer = relation([
    { name: 'id', type: 'integer', distinctValues: 1_000_000 },
  ], { columnBatches: true });
  const build = relation([{ name: 'id', type: 'integer' }]);
  const eligible = input(build, integer);

  assert.equal(columnProbeKey(eligible, 300_000), 0);
  assert.equal(columnProbeKey(eligible, 5, true), 0);
  const mixedKeys = {
    ...eligible,
    buildKeyExpressions: [() => 1, () => 2],
    probeKeyExpressions: [() => 1, () => 2],
  };
  assert.equal(columnProbeKey(mixedKeys, 5, true), undefined);
  assert.equal(columnProbeKey(input(build, relation([
    { name: 'id', type: 'integer', distinctValues: 300 },
  ], { columnBatches: true })), 5, true), 0);

  const missingProbeKey: number[] = [];
  missingProbeKey.length = 1;
  const missingBuildKey: number[] = [];
  missingBuildKey.length = 1;
  const invalid = [
    input(build, integer, [0], [0], { keepProbe: true }),
    input(build, integer),
    input(build, integer, [0], [0, 0]),
    input(build, integer, [0], missingProbeKey),
    input(build, integer, missingBuildKey),
    input(build, relation(integer.columns)),
    input(build, relation(integer.columns, {
      operator: 'Filter', columnBatches: true,
    })),
    input(build, relation([
      ...integer.columns,
      { name: 'a', type: 'integer' },
    ], { columnBatches: true })),
    input(build, relation(integer.columns, { columnBatches: true })),
    input(build, relation([
      { name: 'id', type: 'integer', distinctValues: 300 },
    ], { columnBatches: true })),
  ];
  for (const candidate of invalid) {
    assert.equal(columnProbeKey(candidate, 2), undefined);
  }
  assert.equal(columnProbeKey(input(build, relation([
    { name: 'id', type: 'string', distinctValues: 1_000_000 },
  ], { columnBatches: true })), 300_000), undefined);
  assert.equal(columnProbeKey(input(build, relation([
    { name: 'id', type: 'bigint', distinctValues: 1_000_000 },
  ], { columnBatches: true })), 300_000), undefined);
  assert.equal(columnProbeKey(eligible, 0), undefined);
  assert.equal(columnProbeKey(eligible, 400_000, true), undefined);
});

test('adds single-key build filters and replaces larger filters', () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer', distinctValues: 1000 },
  ];
  const probe = relation(columns);
  const probeFilters: RuntimeFilter[] = [{
    column: 0,
    values: [1, 2, 3],
  }];
  const join = input(
    relation(columns),
    probe,
    [0],
    [0],
    { probeFilters },
  );
  const index: BuildIndex = new Map<HashKey, JoinEntry | JoinEntry[]>([
    [1, entry([1])],
    [2, entry([2])],
  ]);

  addBuildFilters(join, index);
  assert.deepEqual(probeFilters, [{ column: 0, values: [1, 2] }]);
});

test('builds composite filters from single and duplicate index buckets', () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer', distinctValues: 1000 },
    { name: 'tenant', type: 'bigint', distinctValues: 1000 },
  ];
  const filters: RuntimeFilter[] = [];
  const join = input(
    relation(columns),
    relation(columns),
    [0, 1],
    [0, 1],
    { probeFilters: filters },
  );
  const index: BuildIndex = new Map<HashKey, JoinEntry | JoinEntry[]>([
    ['a', entry([7, 10n])],
    ['b', [entry([8, 20n]), entry([8, 21n])]],
  ]);

  addBuildFilters(join, index);
  assert.deepEqual(filters, [
    { column: 0, values: [7, 8] },
    { column: 1, values: [10, 20, 21] },
  ]);
});

test('skips unsupported, empty, oversized, and unsafe build key filters', () => {
  const integer = relation([
    { name: 'id', type: 'integer', distinctValues: 1000 },
  ]);
  const build = relation(integer.columns);
  const noFilter = (overrides: Partial<JoinInputPlan>, index: BuildIndex) => {
    const filters: RuntimeFilter[] = [];
    addBuildFilters(
      input(build, integer, [0], [0], { probeFilters: filters, ...overrides }),
      index,
    );
    assert.deepEqual(filters, []);
  };

  noFilter({ buildKeys: [] }, new Map([[1, entry([1])]]));
  noFilter({}, new Map());
  noFilter({}, new Map([[2 ** 32, entry([2 ** 32])]]));
  noFilter({}, new Map([['unsafe', entry([1])]]));

  const big = relation([
    { name: 'id', type: 'bigint', distinctValues: 1000 },
  ]);
  const bigFilters: RuntimeFilter[] = [];
  addBuildFilters(
    input(relation(big.columns), big, [0], [0], { probeFilters: bigFilters }),
    new Map([[1n << 63n, entry([1n << 63n])]]),
  );
  assert.deepEqual(bigFilters, []);

  const manyDistinct = relation([
    { name: 'id', type: 'integer', distinctValues: 3 },
  ]);
  const oversized: RuntimeFilter[] = [];
  addBuildFilters(
    input(build, manyDistinct, [0], [0], { probeFilters: oversized }),
    new Map([[1, entry([1])], [2, entry([2])]]),
  );
  assert.deepEqual(oversized, []);
});

test('bounds composite key collection at the probe filter limit', () => {
  const columns: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer', distinctValues: 3 },
    { name: 'tenant', type: 'bigint', distinctValues: 3 },
  ];
  const filters: RuntimeFilter[] = [];
  addBuildFilters(
    input(relation(columns), relation(columns), [0, 1], [0, 1], {
      probeFilters: filters,
    }),
    new Map<HashKey, JoinEntry | JoinEntry[]>([
      ['a', entry([1, 10n])],
      ['b', [entry([2, 20n]), entry([3, 30n])]],
    ]),
  );
  assert.deepEqual(filters, []);
});

test('propagates to every compatible partner after projection in either direction', () => {
  const one = relation([{ name: 'id', type: 'integer' }]);
  const many = relation([
    { name: 'wide', type: 'bigint' },
    { name: 'a', type: 'integer' },
    { name: 'b', type: 'integer' },
  ]);
  const filters = [{ column: 0, values: [4] }];
  const partners = [{ column: 1, values: [4] }, { column: 2, values: [4] }];
  assert.deepEqual(
    propagatedFilters(one, many, [[0, 0], [0, 1], [0, 2]], [0], filters),
    { leftFilters: filters, rightFilters: partners },
  );
  assert.deepEqual(
    propagatedFilters(many, one, [[0, 0], [1, 0], [2, 0]], [3], filters),
    { leftFilters: partners, rightFilters: filters },
  );
});

test('stops collecting over-limit keys inside a duplicate bucket', () => {
  const table = relation([
    { name: 'id', type: 'integer', distinctValues: 3 },
    { name: 'tenant', type: 'integer', distinctValues: 3 },
  ]);
  const probeFilters: RuntimeFilter[] = [];
  const rows = [entry([1, 1]), entry([2, 2]), entry([3, 3])];
  Object.defineProperty(rows, 2, {
    get() { throw new Error('Read past filter limit'); },
  });
  addBuildFilters(
    input(table, table, [0, 1], [0, 1], { probeFilters }),
    new Map([['bucket', rows]]),
  );
  assert.deepEqual(probeFilters, []);
});
