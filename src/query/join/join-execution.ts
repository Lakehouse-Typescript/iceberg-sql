import type { Evaluate } from '../../expression/expression.ts';
import type { JoinType } from '../../parser/ast.ts';
import {
  flattenBatches, transformBatches,
} from '../../query-plan/plan.ts';
import type {
  ReadCount,
  Relation,
  RowBatch,
  RuntimeFilter,
  RuntimeFilters,
} from '../../query-plan/plan.ts';
import type { NamedJoinColumns } from './join-output.ts';
import {
  hasHashKeys,
  joinValue,
} from './join-keys.ts';
import {
  columnMatcher,
  matchColumns,
  matchesRows,
} from './join-matching.ts';
import { exactMatch, isMutableSqlRow } from './join-execution-match.ts';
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
import { isLeftOnlyJoin } from './join-type.ts';
import {
  comparisonCoercion,
  equal,
  promoteValue,
  truth,
  valueType,
  type ComparisonCoercion,
  type HashKey,
  type SqlRow,
  type SqlValue,
} from '../../values/values.ts';
import {
  automaticJoinSpill, joinSpillLimit, workingMemory,
} from '../../runtime/working-memory.ts';
import { SqlLimitError } from '../../runtime/limits.ts';
import { findSpillRuntime } from '../../runtime/sqlite-spill.ts';
import { buildIndex } from './join-build-index.ts';
import { executeSpilledJoin } from './join-spill-execution.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';
import { countEquiJoin } from './join-cardinality.ts';

export interface JoinExecutionPlan {
  readonly left: Relation;
  readonly right: Relation;
  readonly type: JoinType;
  readonly keys: readonly [number, number][];
  readonly leftKeys: readonly number[];
  readonly rightKeys: readonly number[];
  readonly coercions: readonly (ComparisonCoercion | undefined)[] | undefined;
  readonly leftKeyExpressions?: readonly Evaluate[] | undefined;
  readonly rightKeyExpressions?: readonly Evaluate[] | undefined;
  readonly keyNullsMatch?: readonly boolean[] | undefined;
  readonly expressionCoercions?:
    readonly (ComparisonCoercion | undefined)[] | undefined;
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
  readonly buildKeyExpressions?: readonly Evaluate[] | undefined;
  readonly probeKeyExpressions?: readonly Evaluate[] | undefined;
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
    leftKeyExpressions,
    rightKeyExpressions,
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
    buildKeyExpressions: buildRight
      ? rightKeyExpressions
      : leftKeyExpressions,
    probeKeyExpressions: buildRight
      ? leftKeyExpressions
      : rightKeyExpressions,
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
  key?: HashKey | null;
}

export type BuildIndex = ReadonlyMap<HashKey, JoinEntry | JoinEntry[]>;

export type JoinMatch = (
  row: SqlRow,
  entry: JoinEntry,
  reuseProbeRow?: boolean,
) => SqlRow | undefined;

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
        ([a, b]) => {
          const leftValue = joinValue(output, a);
          const rightValue = joinValue(output, left.columns.length + b);
          const leftType = left.columns[a]?.type;
          const rightType = plan.right.columns[b]?.type;
          const type = comparisonCoercion([
            !leftType || leftType === 'unknown'
              ? valueType(leftValue)
              : leftType,
            !rightType || rightType === 'unknown'
              ? valueType(rightValue)
              : rightType,
          ]);
          return equal(
            type ? promoteValue(leftValue, type) : leftValue,
            type ? promoteValue(rightValue, type) : rightValue,
          ) === true;
        },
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
  const build = await buildIndex(plan, inputs, signal, memory);
  if (build.kind === 'spill') {
    return { ...inputs, ...build };
  }
  const { all, index } = build;
  const match = matcher(plan, inputs);
  const column = isLeftOnlyJoin(plan.type)
    ? undefined
    : columnProbeKey(
        inputs,
        index.size,
        Boolean(memory) ||
          !probe.supportsRuntimeFilter ||
          index.size <= smallIndexKeyCap,
      );
  if (
    probe.supportsRuntimeFilter &&
    !keepProbe &&
    (column === undefined || index.size <= smallIndexKeyCap)
  ) {
    addBuildFilters(inputs, index, memory);
  }
  return {
    kind: 'memory' as const,
    ...inputs,
    column,
    index,
    match,
    matches: matchesRows(plan, inputs, all, index, match, signal),
    unmatched: () => unmatchedBuildRows(plan, inputs, all),
    skipProbe: hasHashKeys(plan.keys, plan.leftKeyExpressions) &&
      !keepProbe && index.size === 0,
  };
}

function countWithSpill(
  count: ReadCount,
  enabled: (signal?: AbortSignal) => boolean,
  rows: (signal?: AbortSignal) => AsyncIterable<SqlRow, void, unknown>,
): ReadCount {
  return async (signal) => {
    if (!enabled(signal)) {
      try {
        return await count(signal);
      } catch (error) {
        if (!automaticJoinSpill(signal) ||
            !(error instanceof SqlLimitError) || !findSpillRuntime()) {
          throw error;
        }
      }
    }
    let total = 0n;
    for await (const _ of rows(signal)) {
      total++;
    }
    return total;
  };
}

async function* memoryJoinBatches(
  plan: JoinExecutionPlan,
  prepared: Extract<Awaited<ReturnType<typeof prepare>>, { kind: 'memory' }>,
  signal?: AbortSignal,
): AsyncGenerator<RowBatch, void, unknown> {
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
  } = prepared;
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
      yield matchColumns(column, batch, index, match, signal, projectColumn);
    }
  } else if (!skipProbe) {
    const scan = requireValue(probe.batches, 'Missing batch scan');
    const joined = transformBatches(
      scan.call(probe, signal, probeFilters),
      matches,
      signal,
    );
    for await (const batch of joined) {
      yield batch;
    }
  }
  if (keepBuild) {
    yield unmatched();
  }
}

export function executeJoin(plan: JoinExecutionPlan) {
  const countEqui = countEquiJoin(plan);
  const defaultProbe = plan.defaultBuildRight ? plan.left : plan.right;
  const operator = hasHashKeys(plan.keys, plan.leftKeyExpressions)
    ? 'HashJoin'
    : 'NestedLoopJoin';
  const spills = (signal?: AbortSignal) =>
    operator === 'HashJoin' && joinSpillLimit(signal) !== undefined &&
    !automaticJoinSpill(signal);
  const spilled = (signal?: AbortSignal, filter?: RuntimeFilters) => {
    const inputs = chooseInputs(plan, filter);
    return executeSpilledJoin(plan, inputs, matcher(plan, inputs), signal);
  };
  const leftOnly = isLeftOnlyJoin(plan.type);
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
      if (spills(signal)) {
        yield spilled(signal, filter);
        return;
      }
      const memory = workingMemory(signal)?.reserve(operator);
      try {
        const prepared = await prepare(plan, signal, filter, memory);
        if (prepared.kind === 'spill') {
          yield executeSpilledJoin(
            plan, prepared, matcher(plan, prepared), signal, prepared,
          );
          return;
        }
        yield* memoryJoinBatches(plan, prepared, signal);
      } finally {
        memory?.release();
      }
    };
  async function* rows(
    signal?: AbortSignal,
    filter?: RuntimeFilters,
  ): AsyncGenerator<SqlRow, void, unknown> {
    if (spills(signal)) {
      yield* spilled(signal, filter);
      return;
    }
    const memory = workingMemory(signal)?.reserve(operator);
    try {
      const prepared = await prepare(plan, signal, filter, memory);
      if (prepared.kind === 'spill') {
        yield* executeSpilledJoin(
          plan, prepared, matcher(plan, prepared), signal, prepared,
        );
        return;
      }
      const { matches, probe, unmatched, skipProbe, probeFilters } =
        prepared;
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
  const countRows = countEqui && countWithSpill(countEqui, spills, spilled);
  return {
    ...(countRows && { countRows }),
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
