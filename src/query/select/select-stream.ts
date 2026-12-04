import type { Expr } from '../../parser/ast.ts';
import type { ColumnCursor, Evaluate } from '../../expression/expression.ts';
import {
  isList, isMap, isStruct, rowKey, truth,
} from '../../values/values.ts';
import type { SqlValue,SqlRow } from '../../values/values.ts';
import type { ColumnBatch, ColumnVector } from '../../table-source/source.ts';
import {
  batchesFor, filterBatch, mapBatch, transformBatches,
} from '../../query-plan/plan.ts';
import type { PlanStep, Relation } from '../../query-plan/plan.ts';
import { measureBatches, measureRows } from '../../runtime/profile.ts';
import { requireValue } from '../../shared/require-value.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import { workingMemory } from '../../runtime/working-memory.ts';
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

export async function* filterColumnBatches(
  input: AsyncIterable<ColumnBatch, unknown, unknown>,
  predicate: Evaluate<ColumnCursor>,
  signal?: AbortSignal,
): AsyncGenerator<ColumnBatch, void, unknown> {
  let count = 0;
  for await (const batch of input) {
    const { rowCount, vectors } = batch;
    const cursor = { vectors, index: 0 };
    let selected: number[] | undefined;
    for (let index = 0; index < rowCount; index++) {
      if (
        signal && ++count % cooperativeYieldInterval === 0 &&
          cooperativeYieldsEnabled(signal)
      ) {
        await cooperativeYield(signal);
      } else {
        signal?.throwIfAborted();
      }
      cursor.index = index;
      if (truth(predicate(cursor)) === true) {
        selected?.push(index);
      } else {
        selected ??= Array.from({ length: index }, (_, previous) => previous);
      }
    }
    if (!selected) {
      yield batch;
    } else if (selected.length) {
      const indices = selected;
      yield {
        rowCount: indices.length,
        vectors: vectors.map((vector) => remapVector(vector, indices)),
      };
    }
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
      if (seen.has(key)) {
        continue;
      }
      memory?.value(key, memoryEstimateBytes.hashEntryKey);
      seen.add(key);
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

function remapVector(
  vector: ColumnVector,
  indices: readonly number[],
): ColumnVector {
  const position = (index: number) =>
    requireValue(indices[index], 'Expected a selected row index');
  const decimal = vector.decimalCoefficient;
  return {
    get: (index) => vector.get(position(index)),
    ...(decimal && {
      decimalCoefficient: (index: number) =>
        decimal.call(vector, position(index)),
    }),
  };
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
