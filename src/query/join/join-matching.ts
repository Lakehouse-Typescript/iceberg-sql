import type {
  ColumnBatch,
  ColumnVector,
} from '../../table-source/source.ts';
import {
  isAsyncIterable,
} from '../../query-plan/plan.ts';
import type {
  RowBatch,
} from '../../query-plan/plan.ts';
import {
  cooperativeYield,
  cooperativeYieldInterval,
  cooperativeYieldsEnabled,
} from '../../runtime/cooperative.ts';
import { requireValue } from '../../shared/require-value.ts';
import {
  hashKey,
  type SqlRow,
  type SqlValue,
} from '../../values/values.ts';
import { joinKey } from './join-keys.ts';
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

export function matchesRows(
  plan: JoinExecutionPlan,
  inputs: JoinInputPlan,
  all: JoinEntry[],
  index: BuildIndex,
  match: JoinMatch,
  signal?: AbortSignal,
) {
  const { probe, probeKeys, keepProbe, combine, build } = inputs;
  const { project, keys, coercions } = plan;
  const nullBuild = build.columns.map(() => null);
  const lookup = keys.length
    ? (row: SqlRow) => {
        const key = joinKey(row, probeKeys, coercions);
        return key === null ? undefined : index.get(key);
      }
    : () => all;
  let visited = 0;
  function* syncMatchedRow(row: SqlRow): Generator<SqlRow, void, unknown> {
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
  function* syncRows(
    rows: Iterable<SqlRow, unknown, unknown>,
  ): Generator<SqlRow, void, unknown> {
    for (const row of rows) {
      yield* syncMatchedRow(row);
    }
  }
  async function* matchedRow(
    row: SqlRow,
  ): AsyncGenerator<SqlRow, void, unknown> {
    const candidates = lookup(row);
    let matched = false;
    if (Array.isArray(candidates)) {
      for (const entry of candidates) {
        if (signal && ++visited % cooperativeYieldInterval === 0) {
          if (cooperativeYieldsEnabled(signal)) {
            await cooperativeYield(signal);
          }
        }
        signal?.throwIfAborted();
        const output = match(row, entry);
        if (output) {
          matched = true;
          yield output;
        }
      }
    } else if (candidates) {
      if (signal && ++visited % cooperativeYieldInterval === 0) {
        if (cooperativeYieldsEnabled(signal)) {
          await cooperativeYield(signal);
        }
      }
      signal?.throwIfAborted();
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
  async function* asyncRows(
    rows: RowBatch,
  ): AsyncGenerator<SqlRow, void, unknown> {
    for await (const row of rows) {
      if (signal && ++visited % cooperativeYieldInterval === 0) {
        if (cooperativeYieldsEnabled(signal)) {
          await cooperativeYield(signal);
        }
      }
      signal?.throwIfAborted();
      yield* matchedRow(row);
    }
  }
  return (rows: RowBatch): RowBatch => {
    if (signal || isAsyncIterable(rows)) {
      return asyncRows(rows);
    }
    return syncRows(rows);
  };
}

export function matchColumns(
  slot: number,
  batch: ColumnBatch,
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
  { rowCount, vectors }: ColumnBatch,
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
  { rowCount, vectors }: ColumnBatch,
  index: BuildIndex,
  match: JoinMatch,
  signal: AbortSignal,
  columnMatch?: ColumnJoinMatch,
): AsyncGenerator<SqlRow, void, unknown> {
  const key = requireValue(vectors[slot], 'Missing join probe key vector');
  let visited = 0;
  for (let row = 0; row < rowCount; row++) {
    if (++visited % cooperativeYieldInterval === 0 &&
      cooperativeYieldsEnabled(signal)) {
      await cooperativeYield(signal);
    }
    signal.throwIfAborted();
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
        if (++visited % cooperativeYieldInterval === 0 &&
          cooperativeYieldsEnabled(signal)) {
          await cooperativeYield(signal);
        }
        signal.throwIfAborted();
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
