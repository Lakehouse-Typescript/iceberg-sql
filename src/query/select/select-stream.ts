import {
  filterColumnBatches as selectColumns,
} from 'spark-typescript/execution';
import type { Expr } from '../../parser/ast.ts';
import type { ColumnCursor, Evaluate } from '../../expression/expression.ts';
import {
  isList, isMap, isStruct, rowKey, truth,
} from '../../values/values.ts';
import type { SqlValue,SqlRow } from '../../values/values.ts';
import type {
  SqlColumnBatch,
} from '../../table-source/source.ts';
import {
  batchesFor, filterBatch, flattenBatches, mapBatch, transformBatches,
} from '../../query-plan/plan.ts';
import type { PlanStep, Relation, RowBatch } from '../../query-plan/plan.ts';
import { measureBatches, measureRows } from '../../runtime/profile.ts';
import { requireValue } from '../../shared/require-value.ts';
import {
  addMemoryTrackedSetValue,
  workingMemory,
} from '../../runtime/working-memory.ts';
import {
  cooperativeYield,
  cooperativeYieldInterval,
  cooperativeYieldsEnabled,
} from '../../runtime/cooperative.ts';

async function* filter(
  input: AsyncIterable<SqlRow, unknown, unknown>,
  predicate: Evaluate,
  signal?: AbortSignal,
): AsyncGenerator<SqlRow, void, unknown> {
  let count = 0;
  for await (const row of input) {
    if (signal && ++count % cooperativeYieldInterval === 0 &&
      cooperativeYieldsEnabled(signal)) {
      await cooperativeYield(signal);
    }
    if (truth(predicate(row)) === true) {
      yield row;
    }
  }
}

export function filteredRows(
  input: SqlRows,
  predicate: Evaluate | undefined,
  step: PlanStep | undefined,
  signal?: AbortSignal,
): SqlRows {
  return step
    ? measureRows(
        step, predicate ? filter(input, predicate, signal) : input, signal,
      )
    : input;
}

export function emptyLimitRows(step?: PlanStep, signal?: AbortSignal): SqlRows {
  return measureRows(
    requireValue(step, 'Expected a LIMIT step'),
    (async function* () {})(),
    signal,
  );
}

export function filteredBatches(
  source: Relation,
  predicate: Evaluate | undefined,
  enabled: boolean,
  signal?: AbortSignal,
  filterStep?: PlanStep | false,
  coalesce = true,
) {
  const batches = enabled ? batchesFor(source, signal) : undefined;
  const filtered = batches && predicate
    ? transformBatches(
        batches,
        (batch) => filterBatch(
          batch, (row) => truth(predicate(row)) === true, signal,
        ),
        signal,
        coalesce,
        workingMemory(signal),
      )
    : batches;
  return filtered && filterStep
    ? measureBatches(filterStep, filtered, signal)
    : filtered;
}

export function projectedBatches(
  source: Relation,
  project: (row: SqlRow) => SqlRow,
  predicate: Evaluate | undefined,
  projectStep: PlanStep,
  filterStep?: PlanStep,
) {
  return (signal?: AbortSignal) => {
    const input = requireValue(
      filteredBatches(source, predicate, true, signal, filterStep),
      'Missing projection batches',
    );
    const projected = transformBatches(
      input,
      (batch) => mapBatch(batch, project, signal),
      signal,
      true,
      workingMemory(signal),
    );
    return measureBatches(projectStep, projected, signal);
  };
}

export function bindWhere<Input>(
  terms: readonly Expr[],
  compile: (term: Expr) => Evaluate<Input>,
): Evaluate<Input> | undefined {
  if (!terms.length) {
    return;
  }
  if (terms.length === 1) {
    return compile(requireValue(terms[0], 'Expected a filter term'));
  }
  const predicates = terms.map(compile);
  return (input) =>
    predicates.every((predicate) => truth(predicate(input)) === true);
}

export function filterColumnBatches(
  input: AsyncIterable<SqlColumnBatch, unknown, unknown>,
  predicate: Evaluate<ColumnCursor>,
  signal?: AbortSignal,
  maximumMatches = Infinity,
): AsyncGenerator<SqlColumnBatch, void, unknown> {
  return selectColumns(
    input, (cursor) => truth(predicate(cursor)) === true, signal,
    maximumMatches, workingMemory(signal),
  );
}

/**
 * Consume borrowed projections synchronously and copy only new distinct values.
 */
export async function* distinctProjection(
  input: AsyncIterable<RowBatch, unknown, unknown>,
  signal?: AbortSignal,
): AsyncGenerator<SqlRow, void, unknown> {
  const seen = new Set<string>();
  const memory = workingMemory(signal)?.reserve('Distinct');
  try {
    const keep = (row: SqlRow) => addMemoryTrackedSetValue(seen,
      rowKey(row), memory);
    const batches = transformBatches(
      input,
      batch => mapBatch(filterBatch(batch, keep, signal),
        canonicalDistinctRow, signal),
      signal,
      false,
    );
    yield* flattenBatches(batches, signal);
  } finally {
    memory?.release();
  }
}

export async function* distinctRows<T>(
  input: AsyncIterable<T, unknown, unknown>,
  row: (item: T) => SqlRow,
  signal?: AbortSignal,
  normalize?: (item: T) => T,
): AsyncGenerator<T, void, unknown> {
  const seen = new Set<string>();
  const memory = workingMemory(signal)?.reserve('Distinct');
  let count = 0;
  try {
    for await (const item of input) {
      if (signal && ++count % cooperativeYieldInterval === 0 &&
        cooperativeYieldsEnabled(signal)) {
        await cooperativeYield(signal);
      }
      const key = rowKey(row(item));
      if (!addMemoryTrackedSetValue(seen, key, memory)) {
        continue;
      }
      yield normalize ? normalize(item) : item;
    }
  } finally {
    memory?.release();
  }
}

function canonicalDistinctValue(value: SqlValue): SqlValue {
  if (typeof value === 'number' && value === 0) {
    return 0;
  }
  if (isList(value)) {
    return { ...value, elements: value.elements.map(canonicalDistinctValue) };
  }
  if (isStruct(value)) {
    return {
      ...value,
      fields: Object.fromEntries(Object.entries(value.fields).map(
        ([name, item]) => [name, canonicalDistinctValue(item)],
      )),
    };
  }
  if (isMap(value)) {
    return {
      ...value,
      entries: value.entries.map(
        ([key, item]): readonly [SqlValue, SqlValue] => [
          canonicalDistinctValue(key), canonicalDistinctValue(item),
        ],
      ),
    };
  }
  return value;
}

export function canonicalDistinctRow(row: SqlRow): SqlRow {
  return row.map(canonicalDistinctValue);
}

export async function* paginate(
  input: AsyncIterable<SqlRow, unknown, unknown>,
  offset: number,
  limit: number,
): AsyncGenerator<SqlRow, void, unknown> {
  if (!limit) {
    return;
  }
  let skipped = 0,
    emitted = 0;
  for await (const row of input) {
    if (skipped++ < offset) {
      continue;
    }
    yield row;
    if (++emitted === limit) {
      return;
    }
  }
}

export type SqlRows = AsyncIterable<SqlRow, unknown, unknown>;

export async function* projectRows<T>(
  rows: SqlRows,
  project: (row: SqlRow) => T,
): AsyncGenerator<T, void, unknown> {
  for await (const row of rows) {
    yield project(row);
  }
}
