import type {
  SqlColumnBatch,
  ColumnVector,
} from '../../table-source/source.ts';
import {
  isAsyncIterable,
} from '../../query-plan/plan.ts';
import type {
  Relation,
  RowBatch,
} from '../../query-plan/plan.ts';
import {
  cooperativeYield,
  cooperativeYieldInterval,
  cooperativeYieldsDisabled,
} from '../../runtime/cooperative.ts';
import { recordJoinComparison } from '../../runtime/query-limits.ts';
import { requireValue } from '../../shared/require-value.ts';
import {
  hashKey,
  type SqlRow,
  type SqlValue,
} from '../../values/values.ts';
import { evaluatedJoinKey, joinKey } from './join-keys.ts';
import { isLeftOnlyJoin } from './join-type.ts';
import type {
  BuildIndex,
  JoinEntry,
  JoinExecutionPlan,
  JoinInputPlan,
  JoinMatch,
} from './join-execution.ts';

export type ColumnJoinMatch = (
  vectors: readonly ColumnVector[],
  row: number,
  key: SqlValue,
  entry: JoinEntry,
) => SqlRow;

export function columnMatcher(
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

type Candidates = JoinEntry | JoinEntry[] | undefined;

interface MatchVisitState {
  visited: number;
}

function visitWorkDue(
  signal: AbortSignal | undefined,
  state: MatchVisitState,
): boolean {
  if (!signal || ++state.visited % cooperativeYieldInterval !== 0) {
    return false;
  }
  signal.throwIfAborted();
  return !cooperativeYieldsDisabled(signal);
}

function* syncLeftOnlyRow(
  plan: JoinExecutionPlan,
  row: SqlRow,
  candidates: Candidates,
  match: JoinMatch,
  reusableProbe: boolean | undefined,
  project: (row: SqlRow) => SqlRow,
): Generator<SqlRow, void, unknown> {
  let matched: SqlRow | undefined;
  if (Array.isArray(candidates)) {
    for (const entry of candidates) {
      matched = match(row, entry);
      if (matched) {
        break;
      }
    }
  } else if (candidates) {
    matched = match(row, candidates, reusableProbe);
  }
  if (plan.type === 'SEMI JOIN' ? matched : !matched) {
    yield matched ?? project(row);
  }
}

async function* asyncLeftOnlyRow(
  plan: JoinExecutionPlan,
  row: SqlRow,
  candidates: Candidates,
  match: JoinMatch,
  reusableProbe: boolean | undefined,
  project: (row: SqlRow) => SqlRow,
  signal: AbortSignal | undefined,
  state: MatchVisitState,
): AsyncGenerator<SqlRow, void, unknown> {
  let matched: SqlRow | undefined;
  if (Array.isArray(candidates)) {
    for (const entry of candidates) {
      if (visitWorkDue(signal, state)) {
        await cooperativeYield(signal);
      }
      recordJoinComparison(signal);
      matched = match(row, entry);
      if (matched) {
        break;
      }
    }
  } else if (candidates) {
    if (visitWorkDue(signal, state)) {
      await cooperativeYield(signal);
    }
    recordJoinComparison(signal);
    matched = match(row, candidates, reusableProbe);
  }
  if (plan.type === 'SEMI JOIN' ? matched : !matched) {
    yield matched ?? project(row);
  }
}

function* syncRows(
  rows: Iterable<SqlRow, unknown, unknown>,
  matchRow: (row: SqlRow) => Iterable<SqlRow, unknown, unknown>,
): Generator<SqlRow, void, unknown> {
  for (const row of rows) {
    yield* matchRow(row);
  }
}

async function* asyncRows(
  rows: RowBatch,
  matchRow: (row: SqlRow) => AsyncIterable<SqlRow, unknown, unknown>,
  signal: AbortSignal | undefined,
  state: MatchVisitState,
): AsyncGenerator<SqlRow, void, unknown> {
  signal?.throwIfAborted();
  for await (const row of rows) {
    if (visitWorkDue(signal, state)) {
      await cooperativeYield(signal);
    }
    yield* matchRow(row);
  }
  signal?.throwIfAborted();
}

export function matchesRows(
  plan: JoinExecutionPlan,
  inputs: JoinInputPlan,
  all: JoinEntry[],
  index: BuildIndex,
  match: JoinMatch,
  signal?: AbortSignal,
) {
  const {
    probe, probeKeys, probeKeyExpressions, keepProbe, combine, build,
  } = inputs;
  const { project, keys, coercions } = plan;
  const nullBuild = build.columns.map(() => null);
  const leftOnly = isLeftOnlyJoin(plan.type);
  const lookup = (row: SqlRow) => {
    if (probeKeyExpressions) {
      const key = evaluatedJoinKey(
        row,
        probeKeyExpressions,
        plan.expressionCoercions,
        plan.keyNullsMatch,
      );
      return key === null ? undefined : index.get(key);
    }
    if (!keys.length) {
      return all;
    }
    const key = joinKey(row, probeKeys, coercions);
    return key === null ? undefined : index.get(key);
  };
  const state: MatchVisitState = { visited: 0 };
  function* syncMatchedRow(row: SqlRow): Generator<SqlRow, void, unknown> {
    const candidates = lookup(row);
    if (leftOnly) {
      yield* syncLeftOnlyRow(
        plan, row, candidates, match, probe.reusableRows, project,
      );
      return;
    }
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
      const output = match(row, candidates, probe.reusableRows);
      if (output) {
        matched = true;
        yield output;
      }
    }
    if (!matched && keepProbe) {
      yield project(combine(row, nullBuild));
    }
  }
  async function* matchedRow(
    row: SqlRow,
  ): AsyncGenerator<SqlRow, void, unknown> {
    const candidates = lookup(row);
    if (leftOnly) {
      yield* asyncLeftOnlyRow(
        plan,
        row,
        candidates,
        match,
        probe.reusableRows,
        project,
        signal,
        state,
      );
      return;
    }
    let matched = false;
    if (Array.isArray(candidates)) {
      for (const entry of candidates) {
        if (visitWorkDue(signal, state)) {
          await cooperativeYield(signal);
        }
        recordJoinComparison(signal);
        const output = match(row, entry);
        if (output) {
          matched = true;
          yield output;
        }
      }
    } else if (candidates) {
      if (visitWorkDue(signal, state)) {
        await cooperativeYield(signal);
      }
      recordJoinComparison(signal);
      const output = match(row, candidates, probe.reusableRows);
      if (output) {
        matched = true;
        yield output;
      }
    }
    if (!matched && keepProbe) {
      yield project(combine(row, nullBuild));
    }
  }
  return (rows: RowBatch): RowBatch => {
    if (signal || isAsyncIterable(rows)) {
      return asyncRows(rows, matchedRow, signal, state);
    }
    return syncRows(rows, syncMatchedRow);
  };
}

export function matchColumns(
  slot: number,
  batch: SqlColumnBatch,
  index: BuildIndex,
  match: JoinMatch,
  signal?: AbortSignal,
  columnMatch?: ColumnJoinMatch,
): RowBatch {
  return signal
    ? asyncMatchColumns(slot, batch, index, match, signal, columnMatch)
    : syncMatchColumns(slot, batch, index, match, columnMatch);
}

function* syncMatchColumns(
  slot: number,
  { rowCount, vectors }: SqlColumnBatch,
  index: BuildIndex,
  match: JoinMatch,
  columnMatch?: ColumnJoinMatch,
): Generator<SqlRow, void, unknown> {
  const key = requireValue(vectors[slot], 'Missing join probe key vector');
  for (let row = 0; row < rowCount; row++) {
    const value = key.get(row);
    if (value === null) {
      continue;
    }
    const candidates = index.get(hashKey(value));
    if (!candidates) {
      continue;
    }
    if (Array.isArray(candidates)) {
      for (const entry of candidates) {
        const output = columnMatch
          ? columnMatch(vectors, row, value, entry)
          : match(
              vectors.map((vector, position) =>
                position === slot ? value : vector.get(row),
              ),
              entry,
            );
        if (output) {
          yield output;
        }
      }
    } else {
      const output = columnMatch
        ? columnMatch(vectors, row, value, candidates)
        : match(
            vectors.map((vector, position) =>
              position === slot ? value : vector.get(row),
            ),
            candidates,
          );
      if (output) {
        yield output;
      }
    }
  }
}

async function* asyncMatchColumns(
  slot: number,
  { rowCount, vectors }: SqlColumnBatch,
  index: BuildIndex,
  match: JoinMatch,
  signal: AbortSignal,
  columnMatch?: ColumnJoinMatch,
): AsyncGenerator<SqlRow, void, unknown> {
  const key = requireValue(vectors[slot], 'Missing join probe key vector');
  const state: MatchVisitState = { visited: 0 };
  signal.throwIfAborted();
  for (let row = 0; row < rowCount; row++) {
    if (visitWorkDue(signal, state)) {
      await cooperativeYield(signal);
    }
    const value = key.get(row);
    if (value === null) {
      continue;
    }
    const candidates = index.get(hashKey(value));
    if (!candidates) {
      continue;
    }
    if (Array.isArray(candidates)) {
      for (const entry of candidates) {
        if (visitWorkDue(signal, state)) {
          await cooperativeYield(signal);
        }
        recordJoinComparison(signal);
        const output = columnMatch
          ? columnMatch(vectors, row, value, entry)
          : match(
              vectors.map((vector, position) =>
                position === slot ? value : vector.get(row),
              ),
              entry,
            );
        if (output) {
          yield output;
        }
      }
    } else {
      recordJoinComparison(signal);
      const output = columnMatch
        ? columnMatch(vectors, row, value, candidates)
        : match(
            vectors.map((vector, position) =>
              position === slot ? value : vector.get(row),
            ),
            candidates,
          );
      if (output) {
        yield output;
      }
    }
  }
  signal.throwIfAborted();
}
