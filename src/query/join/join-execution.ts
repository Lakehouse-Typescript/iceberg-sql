import { hasJoinBudget } from '../../runtime/query-limits.ts';
import { partitionJoin } from './partition-join.ts';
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
  directColumnJoin,
  matchColumns,
  matchesRows,
} from './join-matching.ts';
import {
  createJoinMatch, estimatedJoinInputBytes, planJoinInputs, planJoinStorage,
} from 'spark-typescript/execution';
import {
  factorizedAggregateGroups, factorizedAggregateRows,
    factorizedCountGroups, factorizedNumericGroups,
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
import { countEquiJoin, numericJoinTotals } from './join-cardinality.ts';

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

export type JoinInputPlan = ReturnType<
  typeof planJoinInputs<Relation, Evaluate, RuntimeFilter>
>;

function chooseInputs(
  plan: JoinExecutionPlan,
  filter?: RuntimeFilters,
): JoinInputPlan {
  const { left, right, keys, kept } = plan;
  const { leftFilters, rightFilters } = plan.canPropagate
    ? propagatedFilters(left, right, keys, kept, filter)
    : { leftFilters: [], rightFilters: [] };
  const needsBoth = Boolean(plan.named || !kept || plan.predicates.length);
  return planJoinInputs<Relation, Evaluate, RuntimeFilter>(
    {
      relation: left, keys: plan.leftKeys, expressions: plan.leftKeyExpressions,
      filters: leftFilters, preserve: plan.preserveLeft,
      needsPayload: needsBoth || plan.leftSlots.length > 0,
    },
    {
      relation: right, keys: plan.rightKeys,
        expressions: plan.rightKeyExpressions,
      filters: rightFilters, preserve: plan.preserveRight,
      needsPayload: needsBoth || plan.rightSlots.length > 0,
    },
    plan.defaultBuildRight,
    filter && left.batches && right.batches ? filteredSize : undefined,
    plan.type === 'SEMI JOIN' || plan.type === 'ANTI JOIN',
  );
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
  const { left, right, named, predicates } = plan;
  function accepts(row: SqlRow): boolean {
    if (!predicates.every((test) => truth(test(row)) === true)) {
      return false;
    }
    if (!named) {
      return true;
    }
    return named.pairs.every(([a, b]) => {
      const leftValue = joinValue(row, a);
      const rightValue = joinValue(row, left.columns.length + b);
      const leftType = left.columns[a]?.type;
      const rightType = right.columns[b]?.type;
      const type = comparisonCoercion([
        !leftType || leftType === 'unknown' ? valueType(leftValue) : leftType,
        !rightType || rightType === 'unknown'
          ? valueType(rightValue) : rightType,
      ]);
      return equal(
        type ? promoteValue(leftValue, type) : leftValue,
        type ? promoteValue(rightValue, type) : rightValue,
      ) === true;
    });
  }
  return createJoinMatch<SqlValue>({
    leftWidth: left.columns.length,
    rightWidth: right.columns.length,
    buildRight: inputs.buildRight,
    keepBuild: inputs.keepBuild,
    kept: plan.kept,
    predicateSlots: plan.predicateSlots,
    accepts: named || predicates.length ? accepts : undefined,
    project: named ? plan.project : undefined,
    combine: inputs.combine,
    value: joinValue,
  });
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
    if (!enabled(signal) && !hasJoinBudget(signal)) {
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
  } else if (!skipProbe && probe.columnBatches &&
      !isLeftOnlyJoin(plan.type) && !plan.named && !plan.predicates.length &&
      !prepared.probeKeyExpressions && prepared.probeKeys.length &&
      !plan.keyNullsMatch?.some(Boolean)) {
    const scan = probe.columnBatches;
    for await (const batch of scan.call(probe, signal, probeFilters)) {
      yield directColumnJoin(plan, prepared, batch, index, signal);
    }
  } else if (!skipProbe) {
    const scan = requireValue(probe.batches, 'Missing batch scan');
    const joined = transformBatches(
      scan.call(probe, signal, probeFilters),
      matches,
      signal,
      true,
      workingMemory(signal),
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
  const numericTotals = numericJoinTotals(plan);
  const defaultProbe = plan.defaultBuildRight ? plan.left : plan.right;
  const operator = hasHashKeys(plan.keys, plan.leftKeyExpressions)
    ? 'HashJoin'
    : 'NestedLoopJoin';
  const spills = (signal?: AbortSignal) => planJoinStorage({
    hashJoin: operator === 'HashJoin', spillLimit: joinSpillLimit(signal),
    automatic: automaticJoinSpill(signal), spillAvailable: false,
  }) === 'spill';
  const estimatedSpill = (signal?: AbortSignal, filter?: RuntimeFilters) => {
    if (operator !== 'HashJoin' || !automaticJoinSpill(signal)) {return false;}
    const availableBytes = workingMemory(signal)?.availableBytes;
    if (availableBytes === undefined || !findSpillRuntime()) {return false;}
    const inputs = chooseInputs(plan, filter);
    return planJoinStorage({
      hashJoin: true, spillLimit: joinSpillLimit(signal), automatic: true,
      spillAvailable: true, availableBytes,
      // Key-only indexes can be much smaller than the full input estimate.
      buildBytes: inputs.countBuildKeys ||
        inputs.build.estimatedBytes === undefined
        ? undefined
        : estimatedJoinInputBytes(
            inputs.build,
            inputs.buildFilters.length ? filteredSize(inputs.build,
              inputs.buildFilters) : undefined,
          ),
    }) === 'spill';
  };
  const spilled = (signal?: AbortSignal, filter?: RuntimeFilters) => {
    const inputs = chooseInputs(plan, filter);
    return executeSpilledJoin(plan, inputs, matcher(plan, inputs), signal);
  };
  const leftOnly = isLeftOnlyJoin(plan.type);
  const numericGroups = leftOnly ? undefined : factorizedNumericGroups(plan);
  const countGroups = leftOnly ? undefined : factorizedCountGroups(plan);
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
      const joined = partitionJoin(plan, signal, filter);
      if (joined) {
        yield joined;
        return;
      }
      if (estimatedSpill(signal, filter)) {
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
    if (estimatedSpill(signal, filter)) {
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
  const countRows = countEqui && countWithSpill(countEqui, spills, rows);
  return {
    ...(countRows && { countRows }),
    ...(numericTotals && { numericJoinTotals: numericTotals }),
    ...(batches && { batches }),
    ...(numericGroups && { factorizedNumericGroups: numericGroups }),
    ...(countGroups && { factorizedCountGroups: countGroups }),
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
