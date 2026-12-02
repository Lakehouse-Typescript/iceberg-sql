import type { Evaluate } from '../../expression/expression.ts';
import type { JoinType } from '../../parser/ast.ts';
import {
  batchesFor, flattenBatches, forEachRow, transformBatches,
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
  matchColumns,
  matchesRows,
} from './join-matching.ts';
import type { ColumnJoinMatch } from './join-matching.ts';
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
  readonly type: JoinType;
  readonly keys: readonly [number, number][];
  readonly leftKeys: readonly number[];
  readonly rightKeys: readonly number[];
  readonly coercions: readonly (ComparisonCoercion | undefined)[] | undefined;
  readonly predicates: readonly Evaluate[];
  readonly predicateSlots: readonly number[] | undefined;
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

export interface JoinEntry {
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

export type JoinMatch = (
  row: SqlRow,
  entry: JoinEntry,
  reuseProbeRow?: boolean,
) => SqlRow | undefined;

function isMutableSqlRow(row: SqlRow): row is SqlValue[] {
  return Array.isArray(row);
}

function exactMatch(
  { kept, left, leftSlots, rightSlots }: JoinExecutionPlan,
  { buildRight, probe, combine }: JoinInputPlan,
): JoinMatch {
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

function matcher(plan: JoinExecutionPlan, inputs: JoinInputPlan): JoinMatch {
  const { left, named, predicates, project } = plan;
  const { buildRight, keepBuild, combine } = inputs;
  const kept = plan.kept;
  const predicateSlots = plan.predicateSlots;
  if (!predicates.length && !named && !keepBuild) {
    return exactMatch(plan, inputs);
  }
  if (
    kept !== undefined &&
    predicateSlots !== undefined &&
    !named
  ) {
    const scratch = new Array<SqlValue>(
      left.columns.length + plan.right.columns.length,
    );
    return (row, entry, reuseProbeRow = false) => {
      const leftRow = buildRight ? row : entry.row;
      const rightRow = buildRight ? entry.row : row;
      for (const slot of predicateSlots) {
        scratch[slot] = slot < left.columns.length
          ? leftRow[slot] ?? null
          : rightRow[slot - left.columns.length] ?? null;
      }
      if (!predicates.every(
        (predicate) => truth(predicate(scratch)) === true,
      )) {
        return;
      }
      if (keepBuild) {
        entry.matched = true;
      }
      if (
        reuseProbeRow &&
        buildRight &&
        !keepBuild &&
        isMutableSqlRow(row)
      ) {
        const result = row;
        for (let index = 0; index < kept.length; index++) {
          const slot = requireValue(kept[index], 'Missing projected join slot');
          result[index] = slot < left.columns.length
            ? leftRow[slot] ?? null
            : rightRow[slot - left.columns.length] ?? null;
        }
        result.length = kept.length;
        return result;
      }
      return kept.map((slot) => slot < left.columns.length
        ? leftRow[slot] ?? null
        : rightRow[slot - left.columns.length] ?? null);
    };
  }
  const scratch = plan.kept !== undefined || named
    ? new Array<SqlValue>(left.columns.length + plan.right.columns.length)
    : undefined;
  const joined = scratch
    ? (row: SqlRow, buildRow: SqlRow): SqlRow => {
        const leftRow = buildRight ? row : buildRow;
        const rightRow = buildRight ? buildRow : row;
        let slot = 0;
        for (const value of leftRow) {
          scratch[slot++] = value;
        }
        for (const value of rightRow) {
          scratch[slot++] = value;
        }
        return scratch;
      }
    : combine;
  return (row, entry) => {
    const output = joined(row, entry.row);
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

function columnMatcher(
  plan: JoinExecutionPlan,
  buildRight: boolean,
  probe: Relation,
  probeKey: number | undefined,
  keepBuild: boolean,
): ColumnJoinMatch | undefined {
  if (
    plan.predicates.length ||
    plan.named ||
    plan.type === 'SEMI JOIN' ||
    plan.type === 'ANTI JOIN' ||
    keepBuild ||
    plan.keys.length !== 1 ||
    probeKey === undefined
  ) {
    return;
  }
  const leftWidth = plan.left.columns.length;
  const probeOffset = buildRight ? 0 : leftWidth;
  const retained = plan.kept ?? Array.from(
    { length: leftWidth + plan.right.columns.length },
    (_value, index) => index,
  );
  const keySlots: number[] = [];
  const probeSlots: { index: number; vectorSlot: number }[] = [];
  const buildSlots: { index: number; slot: number }[] = [];
  for (let index = 0; index < retained.length; index++) {
    const slot = requireValue(retained[index], 'Missing projected join slot');
    const probeSlot = slot - probeOffset;
    if (probeSlot >= 0 && probeSlot < probe.columns.length) {
      if (probeSlot === probeKey) {
        keySlots.push(index);
      } else {
        probeSlots.push({ index, vectorSlot: probeSlot });
      }
    } else {
      buildSlots.push({
        index,
        slot: buildRight ? slot - leftWidth : slot,
      });
    }
  }
  return (vectors, row, key, entry) => {
    const result = new Array<SqlValue>(retained.length);
    for (const index of keySlots) {
      result[index] = key;
    }
    for (const { index, vectorSlot } of probeSlots) {
      result[index] = requireValue(
        vectors[vectorSlot], 'Missing projected join vector',
      ).get(row);
    }
    for (const { index, slot } of buildSlots) {
      result[index] = entry.row[slot] ?? null;
    }
    return result;
  };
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
  const column = plan.type === 'SEMI JOIN' || plan.type === 'ANTI JOIN'
    ? undefined
    : columnProbeKey(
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
    matches: matchesRows(plan, inputs, all, index, match, signal),
    unmatched: () => unmatchedBuildRows(plan, inputs, all),
    skipProbe: plan.keys.length > 0 && !keepProbe && index.size === 0,
  };
}

export function executeJoin(plan: JoinExecutionPlan) {
  const defaultProbe = plan.defaultBuildRight ? plan.left : plan.right;
  const operator = plan.keys.length ? 'HashJoin' : 'NestedLoopJoin';
  const leftOnly = plan.type === 'SEMI JOIN' || plan.type === 'ANTI JOIN';
  const factorizedRows = leftOnly ? undefined : factorizedAggregateRows(plan);
  const factorizedGroups = leftOnly
    ? undefined
    : factorizedAggregateGroups(plan);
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
          buildRight,
          probeKeys,
          column,
          index,
          match,
        } = await prepare(plan, signal, filter, memory);
        if (column !== undefined) {
          const scan = requireValue(probe.columnBatches, 'Missing column scan');
          const projectColumn = columnMatcher(
            plan,
            buildRight,
            probe,
            probeKeys[0],
            keepBuild,
          );
          for await (const batch of scan.call(probe, signal, probeFilters)) {
            yield matchColumns(
              column,
              batch,
              index,
              match,
              signal,
              projectColumn,
            );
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
