import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  matchColumns,
  matchesRows,
} from '../../../src/query/join/join-matching.ts';
import { executeJoin } from '../../../src/query/join/join-execution.ts';
import type {
  BuildIndex,
  JoinEntry,
  JoinExecutionPlan,
  JoinInputPlan,
  JoinMatch,
} from '../../../src/query/join/join-execution.ts';
import type { Relation, RowBatch } from '../../../src/query-plan/plan.ts';
import { hashKey } from '../../../src/values/values.ts';
import type { HashKey, SqlRow } from '../../../src/values/values.ts';
import { joinKey } from '../../../src/query/join/join-keys.ts';
import { disableCooperativeYields } from '../../../src/runtime/cooperative.ts';

function relation(name: string): Relation {
  return {
    columns: [
      { name, type: 'integer' },
      { name: `${name}_label`, type: 'string' },
    ],
    plan: { operator: 'Values' },
    async *rows() {},
  };
}

function joinPlan(
  type: JoinExecutionPlan['type'],
  keys: JoinExecutionPlan['keys'] = [[0, 0]],
): JoinExecutionPlan {
  return {
    left: relation('left_id'),
    right: relation('right_id'),
    type,
    keys,
    leftKeys: keys.map(([left]) => left),
    rightKeys: keys.map(([, right]) => right),
    coercions: undefined,
    predicates: [],
    predicateSlots: undefined,
    named: undefined,
    kept: undefined,
    project: (row) => row,
    leftSlots: [],
    rightSlots: [],
    preserveLeft: false,
    preserveRight: false,
    defaultBuildRight: true,
    canPropagate: undefined,
  };
}

function joinInputs(
  plan: JoinExecutionPlan,
  keepProbe = false,
): JoinInputPlan {
  return {
    buildRight: true,
    build: plan.right,
    probe: plan.left,
    buildKeys: plan.rightKeys,
    probeKeys: plan.leftKeys,
    buildKeyExpressions: undefined,
    probeKeyExpressions: undefined,
    countBuildKeys: false,
    buildFilters: [],
    probeFilters: [],
    keepBuild: false,
    keepProbe,
    combine: (probe, build) => probe.concat(build),
  };
}

function indexFor(entries: JoinEntry[]): BuildIndex {
  const key = joinKey([1], [0]);
  assert(key !== null);
  return new Map([[key, entries]]);
}

function singleIndexFor(entry: JoinEntry): BuildIndex {
  const key = joinKey([1], [0]);
  assert(key !== null);
  return new Map([[key, entry]]);
}

function probeRows(rows: readonly SqlRow[]): RowBatch {
  return rows;
}

async function* asyncProbeRows(
  rows: readonly SqlRow[],
): AsyncGenerator<SqlRow, void, unknown> {
  yield* rows;
}

test('yields cooperatively while probing a large column join batch', async () => {
  const signal = new AbortController().signal;
  const candidates = [{ row: ['first'] }, { row: ['second'] }];
  const index = new Map([[hashKey(1), candidates]]);
  const rows = await Array.fromAsync(matchColumns(
    0,
    {
      rowCount: 1_024,
      vectors: [{ get: () => 1 }],
    },
    index,
    () => undefined,
    signal,
    (_vectors, row, key, entry) => [row, key, entry.row[0] ?? null],
  ));
  assert.equal(rows.length, 2_048);
  assert.deepEqual(rows[0], [0, 1, 'first']);
  assert.deepEqual(rows[1], [0, 1, 'second']);
  assert.deepEqual(rows.at(-1), [1_023, 1, 'second']);

  const disabledController = new AbortController();
  const disabledReason = new Error('stop matching without yielding');
  disableCooperativeYields(disabledController.signal);
  let matches = 0;
  const disabledRows = matchColumns(
    0,
    {
      rowCount: 1_024,
      vectors: [{ get: () => 1 }],
    },
    index,
    () => undefined,
    disabledController.signal,
    (_vectors, row, key, entry) => {
      if (++matches === 1_023) {
        disabledController.abort(disabledReason);
      }
      return [row, key, entry.row[0] ?? null];
    },
  );
  await assert.rejects(
    Array.fromAsync(disabledRows),
    (error: unknown) => error === disabledReason,
  );
});

test('matches synchronous rows for keyed, nested-loop, and outer joins', async () => {
  const entries: JoinEntry[] = [
    { row: [1, 'first'] },
    { row: [1, 'second'] },
  ];
  const matching: JoinMatch = (row, entry) =>
    row[0] === entry.row[0] ? row.concat(entry.row) : undefined;
  const inner = joinPlan('INNER JOIN');
  const matchInner = matchesRows(
    inner, joinInputs(inner), entries, indexFor(entries), matching,
  );
  assert.deepEqual(
    await Array.fromAsync(matchInner(probeRows([
      [1, 'probe'], [2, 'miss'], [null, 'null'],
    ]))),
    [
      [1, 'probe', 1, 'first'],
      [1, 'probe', 1, 'second'],
    ],
  );

  const left = joinPlan('LEFT JOIN');
  const matchLeft = matchesRows(
    left, joinInputs(left, true), entries, indexFor(entries), matching,
  );
  assert.deepEqual(
    await Array.fromAsync(matchLeft(probeRows([
      [1, 'probe'], [2, 'miss'], [null, 'null'],
    ]))),
    [
      [1, 'probe', 1, 'first'],
      [1, 'probe', 1, 'second'],
      [2, 'miss', null, null],
      [null, 'null', null, null],
    ],
  );

  const nested = joinPlan('CROSS JOIN', []);
  const matchNested = matchesRows(
    nested, joinInputs(nested), entries, new Map(), matching,
  );
  assert.deepEqual(
    await Array.fromAsync(matchNested(probeRows([[1, 'probe']]))),
    [
      [1, 'probe', 1, 'first'],
      [1, 'probe', 1, 'second'],
    ],
  );

  const singleIndex = singleIndexFor(entries[0] ?? { row: [1, 'fallback'] });
  const singleMatch = matchesRows(
    inner,
    joinInputs(inner),
    entries,
    singleIndex,
    matching,
  );
  assert.deepEqual(
    await Array.fromAsync(singleMatch(probeRows([[1, 'probe']]))),
    [[1, 'probe', 1, 'first']],
  );

  const semi = joinPlan('SEMI JOIN');
  const matchSemi = matchesRows(
    semi, joinInputs(semi), entries, indexFor(entries), matching,
  );
  assert.deepEqual(
    await Array.fromAsync(matchSemi(probeRows([[1, 'probe'], [2, 'miss']]))),
    [[1, 'probe', 1, 'first']],
  );

  const anti = joinPlan('ANTI JOIN');
  const matchAnti = matchesRows(
    anti,
    joinInputs(anti),
    entries,
    indexFor(entries),
    (row, entry) => row[0] === entry.row[0] ? row : undefined,
  );
  assert.deepEqual(
    await Array.fromAsync(matchAnti(probeRows([[1, 'found'], [2, 'miss']]))),
    [[2, 'miss']],
  );
});

test('implements SEMI and ANTI matching for async rows and cancellation', async () => {
  const entries: JoinEntry[] = Array.from({ length: 1_024 }, (_, index) => ({
    row: [1, index],
  }));
  let visited = 0;
  const matching: JoinMatch = (row, entry) => {
    visited++;
    return entry.row[1] === 1_023 ? row : undefined;
  };
  const semi = joinPlan('SEMI JOIN');
  const signal = new AbortController().signal;
  const matchSemi = matchesRows(
    semi, joinInputs(semi), entries, indexFor(entries), matching, signal,
  );
  assert.deepEqual(
    await Array.fromAsync(
      matchSemi(asyncProbeRows([[1, 'found'], [2, 'miss']])),
    ),
    [[1, 'found']],
  );
  assert.equal(visited, 1_024);

  const anti = joinPlan('ANTI JOIN');
  const matchAnti = matchesRows(
    anti,
    joinInputs(anti),
    entries,
    indexFor(entries),
    (row, entry) => row[0] === entry.row[0] ? row : undefined,
  );
  assert.deepEqual(
    await Array.fromAsync(
      matchAnti(asyncProbeRows([[1, 'found'], [2, 'miss']])),
    ),
    [[2, 'miss']],
  );

  const single = entries[0];
  assert(single);
  const singleSemi = matchesRows(
    semi,
    joinInputs(semi),
    [single],
    singleIndexFor(single),
    (row, entry) => row[0] === entry.row[0] ? row : undefined,
    signal,
  );
  assert.deepEqual(
    await Array.fromAsync(singleSemi(asyncProbeRows([[1, 'found']]))),
    [[1, 'found']],
  );

  const outer = joinPlan('LEFT JOIN');
  const matchOuter = matchesRows(
    outer,
    joinInputs(outer, true),
    entries,
    indexFor(entries),
    matching,
    signal,
  );
  assert.deepEqual(
    await Array.fromAsync(matchOuter(asyncProbeRows([[2, 'miss']]))),
    [[2, 'miss', null, null]],
  );

  const asyncRowsPlan = joinPlan('CROSS JOIN', []);
  const matchAsyncRows = matchesRows(
    asyncRowsPlan,
    joinInputs(asyncRowsPlan),
    [],
    new Map(),
    matching,
    signal,
  );
  const manyProbeRows = Array.from({ length: 1_024 }, (_, index) => [index]);
  assert.deepEqual(
    await Array.fromAsync(matchAsyncRows(asyncProbeRows(manyProbeRows))),
    [],
  );

  const controller = new AbortController();
  const reason = new Error('stop matching rows');
  controller.abort(reason);
  const aborted = matchesRows(
    semi, joinInputs(semi), entries, indexFor(entries), matching,
    controller.signal,
  );
  await assert.rejects(
    Array.fromAsync(aborted(asyncProbeRows([[1, 'found']]))),
    (error: unknown) => error === reason,
  );
});

test('matches columns through vector projection and skips missing keys', async () => {
  const bucket: JoinEntry[] = [
    { row: [1, 'first'] },
    { row: [1, 'second'] },
  ];
  const key = hashKey(1);
  const index = new Map<HashKey, JoinEntry | JoinEntry[]>();
  index.set(key, bucket);
  index.set(hashKey(2), { row: [2, 'single'] });
  const batch = {
    rowCount: 4,
    vectors: [
      { get: (row: number) => [null, 1, 2, 1][row] ?? null },
      { get: (row: number) => ['null', 'a', 'b', 'c'][row] ?? null },
    ],
  };
  const rows = await Array.fromAsync(matchColumns(
    0,
    batch,
    index,
    (probe, entry) => probe.concat(entry.row),
  ));
  assert.deepEqual(rows, [
    [1, 'a', 1, 'first'],
    [1, 'a', 1, 'second'],
    [2, 'b', 2, 'single'],
    [1, 'c', 1, 'first'],
    [1, 'c', 1, 'second'],
  ]);

  const projected = await Array.fromAsync(matchColumns(
    0,
    batch,
    index,
    () => undefined,
    undefined,
    (_vectors, row, value, entry) => [row, value, entry.row[1] ?? null],
  ));
  assert.deepEqual(projected, [
    [1, 1, 'first'],
    [1, 1, 'second'],
    [2, 2, 'single'],
    [3, 1, 'first'],
    [3, 1, 'second'],
  ]);

  await assert.rejects(
    Array.fromAsync(matchColumns(3, batch, index, () => undefined)),
    { sqlCode: 'INTERNAL_ERROR', message: /Missing join probe key vector/ },
  );
});

test('executes projected joins through column and row matching paths', async () => {
  const left: Relation = {
    columns: [
      { name: 'id', type: 'integer' },
      { name: 'label', type: 'string' },
    ],
    plan: { operator: 'Scan' },
    async *rows() {
      yield [1, 'build-one'];
      yield [2, 'build-two'];
    },
  };
  const right: Relation = {
    columns: [
      { name: 'id', type: 'integer' },
      { name: 'label', type: 'string' },
    ],
    plan: { operator: 'Scan' },
    async *rows() {
      yield [1, 'probe-one'];
      yield [3, 'probe-miss'];
    },
    async *batches() {
      yield [[1, 'probe-one'], [3, 'probe-miss']];
    },
    async *columnBatches() {
      yield {
        rowCount: 2,
        vectors: [
          { get: (index: number) => [1, 3][index] ?? null },
          {
            get: (index: number) =>
              ['probe-one', 'probe-miss'][index] ?? null,
          },
        ],
      };
    },
  };
  const plan: JoinExecutionPlan = {
    ...joinPlan('INNER JOIN'),
    left,
    right,
    kept: [1, 2, 3],
    project: (row) => [row[1] ?? null, row[2] ?? null, row[3] ?? null],
    leftSlots: [1],
    rightSlots: [0, 1],
    defaultBuildRight: false,
  };
  assert.deepEqual(
    await Array.fromAsync(executeJoin(plan).rows()),
    [['build-one', 1, 'probe-one']],
  );

  const makeRows = (
    rows: SqlRow[],
    reusableRows = false,
  ): Relation => ({
    columns: left.columns,
    plan: { operator: 'Scan' },
    reusableRows,
    async *rows() {
      yield* rows;
    },
  });
  const projectedPlan = (
    type: JoinExecutionPlan['type'],
    preserveRight: boolean,
    probe: Relation,
    build: Relation,
  ): JoinExecutionPlan => ({
    ...joinPlan(type),
    left: probe,
    right: build,
    predicates: [(row) => row[0] === row[2]],
    predicateSlots: [0, 2],
    kept: [0, 3],
    project: (row) => [row[0] ?? null, row[3] ?? null],
    leftSlots: [0],
    rightSlots: [1],
    preserveLeft: true,
    preserveRight,
    defaultBuildRight: true,
  });
  const reusableInput: SqlRow[] = [[1, 'left-one'], [2, 'left-miss']];
  const reuseResult = await Array.fromAsync(executeJoin(projectedPlan(
    'LEFT JOIN',
    false,
    makeRows(reusableInput, true),
    makeRows([[1, 'right-one'], [3, 'right-three']]),
  )).rows());
  assert.deepEqual(reuseResult, [[1, 'right-one'], [2, null]]);
  assert.deepEqual(reusableInput[0], [1, 'right-one']);
  const nullableReuse = await Array.fromAsync(executeJoin({
    ...projectedPlan(
      'INNER JOIN',
      false,
      makeRows([[4, null]], true),
      makeRows([[4, null]]),
    ),
    kept: [1, 3],
    project: (row) => [row[1] ?? null, row[3] ?? null],
  }).rows());
  assert.deepEqual(nullableReuse, [[null, null]]);

  const fullResult = await Array.fromAsync(executeJoin(projectedPlan(
    'FULL JOIN',
    true,
    makeRows([[1, 'left-one'], [2, 'left-miss']]),
    makeRows([[1, 'right-one'], [3, 'right-three']]),
  )).rows());
  assert.deepEqual(fullResult, [
    [1, 'right-one'],
    [2, null],
    [null, 'right-three'],
  ]);

  const buildLeftRows = makeRows([
    [1, 'left-one'],
    [1, 'left-unmatched'],
    [1, null],
    [null, 'null-left'],
  ]);
  const probeRightRows = makeRows([
    [1, 'left-one'],
    [1, null],
    [3, 'right-three'],
  ]);
  const buildLeftPlan: JoinExecutionPlan = {
    ...projectedPlan(
      'LEFT JOIN', false, buildLeftRows, probeRightRows,
    ),
    predicates: [(row) => row[0] === row[2] && row[1] === row[3]],
    predicateSlots: [0, 1, 2, 3],
    defaultBuildRight: false,
  };
  assert.deepEqual(
    await Array.fromAsync(executeJoin(buildLeftPlan).rows()),
    [[1, 'left-one'], [1, null], [1, null], [null, null]],
  );
  const nullableProjectionPlan: JoinExecutionPlan = {
    ...buildLeftPlan,
    kept: [1, 3],
    project: (row) => [row[1] ?? null, row[3] ?? null],
  };
  assert.deepEqual(
    await Array.fromAsync(executeJoin(nullableProjectionPlan).rows()),
    [
      ['left-one', 'left-one'],
      [null, null],
      ['left-unmatched', null],
      ['null-left', null],
    ],
  );

  const nullBuildKey: JoinExecutionPlan = {
    ...joinPlan('INNER JOIN'),
    left: makeRows([[null, 'null-left'], [1, 'left-one']]),
    right: makeRows([[1, 'right-one']]),
    defaultBuildRight: false,
  };
  assert.deepEqual(
    await Array.fromAsync(executeJoin(nullBuildKey).rows()),
    [[1, 'left-one', 1, 'right-one']],
  );

  const columnRows = (
    rows: SqlRow[],
    supportsRuntimeFilter = false,
  ): Relation => ({
    columns: left.columns,
    plan: { operator: 'Scan' },
    supportsRuntimeFilter,
    async *rows() {
      yield* rows;
    },
    async *batches() {
      yield rows;
    },
    async *columnBatches() {
      yield {
        rowCount: rows.length,
        vectors: [0, 1].map((slot) => ({
          get: (index: number) => rows[index]?.[slot] ?? null,
        })),
      };
    },
  });
  const columnJoin: JoinExecutionPlan = {
    ...joinPlan('INNER JOIN'),
    left: columnRows([[1, null]]),
    right: columnRows([[1, null]]),
    defaultBuildRight: false,
  };
  assert.deepEqual(
    await Array.fromAsync(executeJoin(columnJoin).rows()),
    [[1, null, 1, null]],
  );

  const buildRightColumnJoin: JoinExecutionPlan = {
    ...joinPlan('LEFT JOIN'),
    left: columnRows([[2, null]], true),
    right: columnRows([[2, null]]),
    preserveLeft: true,
    defaultBuildRight: true,
  };
  assert.deepEqual(
    await Array.fromAsync(executeJoin(buildRightColumnJoin).rows()),
    [[2, null, 2, null]],
  );

  const semiJoin: JoinExecutionPlan = {
    ...joinPlan('SEMI JOIN'),
    left: makeRows([[1, 'left-one']]),
    right: makeRows([[1, 'right-one']]),
    kept: [0, 1],
    project: (row) => row.slice(0, 2),
    preserveLeft: true,
  };
  assert.deepEqual(
    await Array.fromAsync(executeJoin(semiJoin).rows()),
    [[1, 'left-one']],
  );
  const antiJoin: JoinExecutionPlan = {
    ...joinPlan('ANTI JOIN'),
    left: makeRows([[2, 'left-miss']]),
    right: makeRows([[1, 'right-one']]),
    kept: [0, 1],
    project: (row) => row.slice(0, 2),
    preserveLeft: true,
  };
  assert.deepEqual(
    await Array.fromAsync(executeJoin(antiJoin).rows()),
    [[2, 'left-miss']],
  );
});
