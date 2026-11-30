import type { Evaluate } from '../../expression/expression.ts';
import type { ColumnBatch } from '../../table-source/source.ts';
import {
  batchesFor, flattenBatches, forEachRow, isAsyncIterable, transformBatches,
} from '../../query-plan/plan.ts';
import type {
  Relation,
  RowBatch,
  RuntimeFilter,
  RuntimeFilters,
} from '../../query-plan/plan.ts';
import type { NamedJoinColumns } from './join-output.ts';
import { joinKey, joinValue } from './join-keys.ts';
import {
  factorizedAggregateGroups, factorizedAggregateRows,
} from './join-factorized-aggregate.ts';
import {
  addBuildFilters,
  columnProbeKey,
  filteredSize,
  propagatedFilters,
  smallIndexKeyCap,
} from './join-runtime-filter.ts';
import { requireValue } from '../../shared/require-value.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import {
  equal,
  hashKey,
  truth,
  type ComparisonCoercion,
  type HashKey,
  type SqlRow,
  type SqlValue,
} from '../../values/values.ts';
import { valueBytes, workingMemory } from '../../runtime/working-memory.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';

export interface JoinExecutionPlan {
  readonly left: Relation;
  readonly right: Relation;
  readonly keys: readonly [number, number][];
  readonly leftKeys: readonly number[];
  readonly rightKeys: readonly number[];
  readonly coercions: readonly (ComparisonCoercion | undefined)[] | undefined;
  readonly predicates: readonly Evaluate[];
  readonly named: NamedJoinColumns | undefined;
  readonly kept: readonly number[] | undefined;
  readonly project: (row: SqlRow) => SqlRow;
  readonly leftSlots: readonly number[];
  readonly rightSlots: readonly number[];
  readonly preserveLeft: boolean;
  readonly preserveRight: boolean;
  readonly defaultBuildRight: boolean;
  readonly canPropagate: boolean | undefined;
}

export interface JoinInputPlan {
  readonly buildRight: boolean;
  readonly build: Relation;
  readonly probe: Relation;
  readonly buildKeys: readonly number[];
  readonly probeKeys: readonly number[];
  readonly buildFilters: readonly RuntimeFilter[];
  readonly probeFilters: RuntimeFilter[];
  readonly keepBuild: boolean;
  readonly keepProbe: boolean;
  readonly combine: (probeRow: SqlRow, buildRow: SqlRow) => SqlRow;
}

function chooseInputs(
  plan: JoinExecutionPlan,
  filter?: RuntimeFilters,
): JoinInputPlan {
  const {
    left,
    right,
    keys,
    kept,
    canPropagate,
    defaultBuildRight,
    preserveLeft,
    preserveRight,
    leftKeys,
    rightKeys,
  } = plan;
  const { leftFilters, rightFilters } = canPropagate
    ? propagatedFilters(left, right, keys, kept, filter)
    : { leftFilters: [], rightFilters: [] };
  const compareFiltered =
    filter &&
    left.batches &&
    right.batches &&
    (leftFilters.length || rightFilters.length);
  const buildRight = compareFiltered
    ? filteredSize(right, rightFilters) <= filteredSize(left, leftFilters)
    : defaultBuildRight;
  return {
    buildRight,
    build: buildRight ? right : left,
    probe: buildRight ? left : right,
    buildKeys: buildRight ? rightKeys : leftKeys,
    probeKeys: buildRight ? leftKeys : rightKeys,
    buildFilters: buildRight ? rightFilters : leftFilters,
    probeFilters: buildRight ? leftFilters : rightFilters,
    keepBuild: buildRight ? preserveRight : preserveLeft,
    keepProbe: buildRight ? preserveLeft : preserveRight,
    combine: buildRight
      ? (probeRow, buildRow) => probeRow.concat(buildRow)
      : (probeRow, buildRow) => buildRow.concat(probeRow),
  };
}

interface JoinEntry {
  row: SqlRow;
  matched?: boolean;
}

export type BuildIndex = ReadonlyMap<HashKey, JoinEntry | JoinEntry[]>;

async function buildIndex(
  plan: JoinExecutionPlan,
  inputs: JoinInputPlan,
  signal?: AbortSignal,
  memory?: MemoryReservation,
) {
  const { build, buildKeys, buildFilters, keepBuild } = inputs;
  const all: JoinEntry[] = [];
  const index = new Map<HashKey, JoinEntry | JoinEntry[]>();
  const hasKeys = plan.keys.length !== 0;
  function add(row: SqlRow): void {
    const key = hasKeys ? joinKey(row, buildKeys, plan.coercions) : null;
    if (hasKeys && key === null && !keepBuild) {
      return;
    }
    memory?.row(row, memoryEstimateBytes.joinResultRow + valueBytes(key));
    const entry = { row };
    if (keepBuild || !hasKeys) {
      all.push(entry);
    }
    if (key === null) {
      return;
    }
    const bucket = index.get(key);
    if (!bucket) {
      index.set(key, entry);
    } else if (Array.isArray(bucket)) {
      bucket.push(entry);
    } else {
      index.set(key, [bucket, entry]);
    }
  }
  const batches = batchesFor(build, signal, buildFilters);
  await forEachRow(
    () => build.rows(signal, buildFilters), batches, add, signal,
  );
  return { all, index };
}

type Match = (row: SqlRow, entry: JoinEntry) => SqlRow | undefined;

function exactMatch(
  { kept, left, leftSlots, rightSlots }: JoinExecutionPlan,
  { buildRight, probe, combine }: JoinInputPlan,
): Match {
  if (!kept) {
    return (row, { row: buildRow }) => combine(row, buildRow);
  }
  const offset = buildRight ? 0 : left.columns.length;
  if (
    kept.length === probe.columns.length &&
    kept.every((slot, index) => slot === offset + index)
  ) {
    return (row) => row;
  }
  return (row, { row: buildRow }) => {
    const leftRow = buildRight ? row : buildRow;
    const rightRow = buildRight ? buildRow : row;
    const result = new Array<SqlValue>(kept.length);
    let index = 0;
    for (const slot of leftSlots) {
      result[index++] = joinValue(leftRow, slot);
    }
    for (const slot of rightSlots) {
      result[index++] = joinValue(rightRow, slot);
    }
    return result;
  };
}

function matcher(plan: JoinExecutionPlan, inputs: JoinInputPlan): Match {
  const { left, named, predicates, project } = plan;
  const { keepBuild, combine } = inputs;
  if (!predicates.length && !named && !keepBuild) {
    return exactMatch(plan, inputs);
  }
  return (row, entry) => {
    const output = combine(row, entry.row);
    if (!predicates.every((test) => truth(test(output)) === true)) {
      return;
    }
    if (
      named &&
      !named.pairs.every(
        ([a, b]) =>
          equal(
            joinValue(output, a),
            joinValue(output, left.columns.length + b),
          ) === true,
      )
    ) {
      return;
    }
    if (keepBuild) {
      entry.matched = true;
    }
    return project(output);
  };
}

function matchesRows(
  plan: JoinExecutionPlan,
  inputs: JoinInputPlan,
  all: JoinEntry[],
  index: BuildIndex,
  match: Match,
) {
  const { probeKeys, keepProbe, combine, build } = inputs;
  const { project, keys, coercions } = plan;
  const nullBuild = build.columns.map(() => null);
  const lookup = keys.length
    ? (row: SqlRow) => {
        const key = joinKey(row, probeKeys, coercions);
        return key === null ? undefined : index.get(key);
      }
    : () => all;
  function* matchedRow(row: SqlRow): Generator<SqlRow, void, unknown> {
    const candidates = lookup(row);
    let matched = false;
    if (Array.isArray(candidates)) {
      for (const entry of candidates) {
        const output = match(row, entry);
        if (output) {
          matched = true;
          yield output;
        }
      }
    } else if (candidates) {
      const output = match(row, candidates);
      if (output) {
        matched = true;
        yield output;
      }
    }
    if (!matched && keepProbe) {
      yield project(combine(row, nullBuild));
    }
  }
  function* syncRows(
    rows: Iterable<SqlRow, unknown, unknown>,
  ): Generator<SqlRow, void, unknown> {
    for (const row of rows) {
      yield* matchedRow(row);
    }
  }
  async function* asyncRows(
    rows: AsyncIterable<SqlRow, unknown, unknown>,
  ): AsyncGenerator<SqlRow, void, unknown> {
    for await (const row of rows) {
      yield* matchedRow(row);
    }
  }
  return (rows: RowBatch): RowBatch =>
    isAsyncIterable(rows) ? asyncRows(rows) : syncRows(rows);
}

function* matchColumns(
  slot: number,
  { rowCount, vectors }: ColumnBatch,
  index: BuildIndex,
  match: Match,
  signal?: AbortSignal,
): Generator<SqlRow, void, unknown> {
  const key = requireValue(vectors[slot], 'Missing join probe key vector');
  for (let row = 0; row < rowCount; row++) {
    signal?.throwIfAborted();
    const value = key.get(row);
    if (value === null) {
      continue;
    }
    const candidates = index.get(hashKey(value));
    if (!candidates) {
      continue;
    }
    const probeRow = vectors.map((vector, position) =>
      position === slot ? value : vector.get(row),
    );
    if (Array.isArray(candidates)) {
      for (const entry of candidates) {
        const output = match(probeRow, entry);
        if (output) {
          yield output;
        }
      }
    } else {
      const output = match(probeRow, candidates);
      if (output) {
        yield output;
      }
    }
  }
}

function* unmatchedBuildRows(
  { project }: JoinExecutionPlan,
  { keepBuild, probe, combine }: JoinInputPlan,
  all: readonly JoinEntry[],
): Generator<SqlRow, void, unknown> {
  if (!keepBuild) {
    return;
  }
  const nullProbe = probe.columns.map(() => null);
  for (const entry of all) {
    if (!entry.matched) {
      yield project(combine(nullProbe, entry.row));
    }
  }
}

async function prepare(
  plan: JoinExecutionPlan,
  signal?: AbortSignal,
  filter?: RuntimeFilters,
  memory?: MemoryReservation,
) {
  const inputs = chooseInputs(plan, filter);
  const { probe, keepProbe } = inputs;
  const { all, index } = await buildIndex(plan, inputs, signal, memory);
  const match = matcher(plan, inputs);
  const column = columnProbeKey(
    inputs,
    index.size,
    Boolean(memory) ||
      !probe.supportsRuntimeFilter ||
      index.size <= smallIndexKeyCap,
  );
  if (
    !memory &&
    probe.supportsRuntimeFilter &&
    !keepProbe &&
    (column === undefined || index.size <= smallIndexKeyCap)
  ) {
    addBuildFilters(inputs, index);
  }
  return {
    ...inputs,
    column,
    index,
    match,
    matches: matchesRows(plan, inputs, all, index, match),
    unmatched: () => unmatchedBuildRows(plan, inputs, all),
    skipProbe: plan.keys.length > 0 && !keepProbe && index.size === 0,
  };
}

export function executeJoin(plan: JoinExecutionPlan) {
  const defaultProbe = plan.defaultBuildRight ? plan.left : plan.right;
  const operator = plan.keys.length ? 'HashJoin' : 'NestedLoopJoin';
  const factorizedRows = factorizedAggregateRows(plan);
  const factorizedGroups = factorizedAggregateGroups(plan);
  const batches =
    defaultProbe.batches &&
    async function* (
      signal?: AbortSignal,
      filter?: RuntimeFilters,
    ): AsyncGenerator<RowBatch, void, unknown> {
      const memory = workingMemory(signal)?.reserve(operator);
      try {
        const {
          matches,
          probe,
          unmatched,
          skipProbe,
          probeFilters,
          keepBuild,
          column,
          index,
          match,
        } = await prepare(plan, signal, filter, memory);
        if (column !== undefined) {
          const scan = requireValue(probe.columnBatches, 'Missing column scan');
          for await (const batch of scan.call(probe, signal, probeFilters)) {
            yield matchColumns(column, batch, index, match, signal);
          }
        } else if (!skipProbe) {
          const scan = requireValue(probe.batches, 'Missing batch scan');
          const joined = transformBatches(
            scan.call(probe, signal, probeFilters), matches, signal,
          );
          for await (const batch of joined) {
            yield batch;
          }
        }
        if (keepBuild) {
          yield unmatched();
        }
      } finally {
        memory?.release();
      }
    };
  async function* rows(
    signal?: AbortSignal,
    filter?: RuntimeFilters,
  ): AsyncGenerator<SqlRow, void, unknown> {
    const memory = workingMemory(signal)?.reserve(operator);
    try {
      const { matches, probe, unmatched, skipProbe, probeFilters } =
        await prepare(plan, signal, filter, memory);
      if (!skipProbe) {
        for await (const row of probe.rows(signal, probeFilters)) {
          for await (const joined of matches([row])) {
            yield joined;
          }
        }
      }
      yield* unmatched();
    } finally {
      memory?.release();
    }
  }
  return {
    ...(batches && { batches }),
    ...(factorizedRows && { factorizedAggregateRows: factorizedRows }),
    ...(factorizedGroups && {
      factorizedAggregateGroups: factorizedGroups,
    }),
    rows: (signal?: AbortSignal, filter?: RuntimeFilters) =>
      batches
        ? flattenBatches(batches(signal, filter), signal)
        : rows(signal, filter),
  };
}
