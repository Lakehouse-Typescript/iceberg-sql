import { SqlError } from '../shared/errors.ts';
import type {
  Column,
  ColumnBatch,
  TableProvider,
} from '../table-source/source.ts';
import type { ScopeColumn } from '../expression/expression.ts';
import type { SqlRow, SqlValue } from '../values/values.ts';
import { explainPredicate } from '../table-source/scan-predicate.ts';
import type { ScanPredicate } from '../table-source/scan-predicate.ts';
import {
  measureColumnBatches,
  measureRows,
  measurePartitionScan,
  profiled,
  scanTelemetry,
} from '../runtime/profile.ts';
import { estimateScanFilterRows } from './filter-estimate.ts';
import { requireValue } from '../shared/require-value.ts';
import { workingMemory } from '../runtime/working-memory.ts';
import { recordScannedRows } from '../runtime/query-limits.ts';
import { batchValues, visitBatch } from './batch-iteration.ts';
import {
  cooperativeYield,
  cooperativeYieldInterval,
  cooperativeYieldsEnabled,
} from '../runtime/cooperative.ts';

export interface PlanStep {
  readonly operator: string;
  readonly detail?: string | undefined;
  readonly inputs?: readonly PlanStep[];
}

export interface Relation {
  readonly columns: readonly ScopeColumn[];
  readonly reusableRows?: boolean | undefined;
  readonly estimatedRows?: number | undefined;
  readonly plan: PlanStep;
  readonly supportsRuntimeFilter?: boolean | undefined;
  readonly exposesDecimalCoefficients?: boolean | undefined;
  rows(
    signal?: AbortSignal,
    runtimeFilters?: RuntimeFilters,
  ): AsyncIterable<SqlRow, unknown, unknown>;
  batches?(
    signal?: AbortSignal,
    runtimeFilters?: RuntimeFilters,
  ): AsyncIterable<RowBatch, unknown, unknown>;
  columnBatches?(
    signal?: AbortSignal,
    runtimeFilters?: RuntimeFilters,
  ): AsyncIterable<ColumnBatch, unknown, unknown>;
  /** Selects output positions while preserving rows and their order. */
  projectSlots?(slots: readonly number[]): Relation;
  runColumnPartitions?<T>(
    program: URL,
    input: unknown,
    signal?: AbortSignal,
    profileSteps?: readonly PlanStep[],
  ): Promise<readonly T[] | undefined>;
  readonly rowNumber?: {
    readonly slot: number;
    rows(
      maximum: number,
      signal?: AbortSignal,
    ): AsyncIterable<SqlRow, unknown, unknown>;
  };
  readonly leftJoinCounts?: {
    readonly leftWidth: number;
    count(
      column: number,
      signal?: AbortSignal,
    ): Promise<
      | AsyncIterable<
          RowBatch<CountedRow>,
          unknown,
          unknown
        >
      | undefined
    >;
  };
  /** Builds weighted input rows for eligible grouped inner joins. */
  readonly factorizedAggregateRows?: (
    groupingSlots: readonly number[],
    distinctSlot: number,
    signal?: AbortSignal,
  ) => AsyncIterable<SqlRow, unknown, unknown> | undefined;
  /** Computes grouped COUNT(*) and COUNT(DISTINCT ...) join summaries. */
  readonly factorizedAggregateGroups?: (
    groupingSlots: readonly number[],
    distinctSlot: number,
    signal?: AbortSignal,
  ) => AsyncIterable<FactorizedAggregateGroup, unknown, unknown> | undefined;
  emptyAggregate?(): SqlRow;
}

export interface FactorizedAggregateGroup {
  readonly row: SqlRow;
  readonly rowCount: bigint;
  readonly distinctCount: bigint;
}

export type RowBatch<Input = SqlRow> =
  | Iterable<Input, unknown, unknown>
  | AsyncIterable<Input, unknown, unknown>;
export interface CountedRow {
  readonly row: SqlRow;
  readonly count: bigint;
}
export interface RuntimeFilter {
  readonly column: number;
  readonly values: readonly (number | bigint)[];
}

export type RuntimeFilters = readonly RuntimeFilter[];

export function batchesFor(
  relation: Relation,
  signal?: AbortSignal,
  runtimeFilters?: RuntimeFilters,
): AsyncIterable<RowBatch, unknown, unknown> | undefined {
  return relation.batches?.(signal, runtimeFilters);
}

export function isAsyncIterable<Input>(
  batch: RowBatch<Input>,
): batch is AsyncIterable<Input, unknown, unknown> {
  return Symbol.asyncIterator in batch;
}

export function mapBatch<Input, Output>(
  batch: RowBatch<Input>,
  map: (row: Input) => Output,
  signal?: AbortSignal,
): RowBatch<Output> {
  if (isAsyncIterable(batch)) {
    return (async function* () {
      for await (const row of batch) {
        signal?.throwIfAborted();
        yield map(row);
      }
    })();
  }
  return (function* () {
    for (const row of batch) {
      signal?.throwIfAborted();
      yield map(row);
    }
  })();
}

export function filterBatch<Input>(
  batch: RowBatch<Input>,
  keep: (row: Input) => boolean,
  signal?: AbortSignal,
): RowBatch<Input> {
  if (isAsyncIterable(batch)) {
    return (async function* () {
      for await (const row of batch) {
        signal?.throwIfAborted();
        if (keep(row)) {
          yield row;
        }
      }
    })();
  }
  return (function* () {
    for (const row of batch) {
      signal?.throwIfAborted();
      if (keep(row)) {
        yield row;
      }
    }
  })();
}

export async function forEachRow<Input>(
  rows: () => AsyncIterable<Input, unknown, unknown>,
  batches: AsyncIterable<RowBatch<Input>, unknown, unknown> | undefined,
  visit: (row: Input) => void,
  signal?: AbortSignal,
): Promise<void> {
  let count = 0;
  if (batches) {
    for await (const batch of batches) {
      count = await visitBatch(batch, visit, signal, count);
    }
  } else {
    for await (const row of rows()) {
      visit(row);
      if (
        signal &&
        ++count % cooperativeYieldInterval === 0 &&
        cooperativeYieldsEnabled(signal)
      ) {
        await cooperativeYield(signal);
      }
    }
  }
}

export async function* flattenBatches(
  batches: AsyncIterable<RowBatch, unknown, unknown>,
  signal?: AbortSignal,
): AsyncGenerator<SqlRow, void, unknown> {
  let count = 0;
  for await (const batch of batches) {
    if (isAsyncIterable(batch)) {
      for await (const row of batch) {
        if (
          signal &&
          ++count % cooperativeYieldInterval === 0 &&
          cooperativeYieldsEnabled(signal)
        ) {
          await cooperativeYield(signal);
        }
        yield row;
      }
    } else {
      for (const row of batch) {
        if (
          signal &&
          ++count % cooperativeYieldInterval === 0 &&
          cooperativeYieldsEnabled(signal)
        ) {
          await cooperativeYield(signal);
        }
        yield row;
      }
    }
  }
}

export async function* transformBatches<Input, Output>(
  batches: AsyncIterable<RowBatch<Input>, unknown, unknown>,
  transform: (batch: RowBatch<Input>) => RowBatch<Output>,
  signal?: AbortSignal,
): AsyncGenerator<RowBatch<Output>, void, unknown> {
  for await (const batch of batches) {
    signal?.throwIfAborted();
    const transformed = transform(batch);
    if (signal) {
      let chunk: Output[] = [];
      for await (const value of batchValues(transformed)) {
        signal.throwIfAborted();
        chunk.push(value);
        const full = chunk.length === cooperativeYieldInterval;
        if (full) {
          yield chunk;
          chunk = [];
        }
        if (full && cooperativeYieldsEnabled(signal)) {
          await cooperativeYield(signal);
        }
      }
      if (chunk.length) {
        yield chunk;
      }
    } else {
      yield transformed;
    }
  }
}

export async function* materializeColumnBatches(
  input: AsyncIterable<ColumnBatch, unknown, unknown>,
  signal?: AbortSignal,
  offset = 0,
  limit = Infinity,
): AsyncGenerator<RowBatch, void, unknown> {
  if (!limit) {
    return;
  }
  for await (const { rowCount, vectors } of input) {
    signal?.throwIfAborted();
    if (rowCount <= offset) {
      offset -= rowCount;
      continue;
    }
    const start = offset;
    const end = Math.min(rowCount, start + limit);
    let chunkStart = start;
    while (chunkStart < end) {
      const chunkEnd = Math.min(end, chunkStart + cooperativeYieldInterval);
      const rows: SqlRow[] = [];
      for (let index = chunkStart; index < chunkEnd; index++) {
        signal?.throwIfAborted();
        const row = new Array<SqlValue>(vectors.length);
        for (const [column, vector] of vectors.entries()) {
          row[column] = vector.get(index);
        }
        rows.push(row);
      }
      yield rows;
      chunkStart = chunkEnd;
      if (signal && chunkStart < end && cooperativeYieldsEnabled(signal)) {
        await cooperativeYield(signal);
      }
    }
    limit -= end - start;
    if (!limit) {
      return;
    }
    offset = 0;
  }
}

export type ReadCount = (signal?: AbortSignal) => Promise<bigint>;

type ScanFilter =
  | { readonly kind: 'none' }
  | { readonly kind: 'exact'; readonly predicate: ScanPredicate }
  | {
      readonly kind: 'partial';
      readonly predicate?: ScanPredicate;
      readonly enforced?: readonly ScanPredicate[];
    };

export interface ScanPlan {
  readonly provider: TableProvider;
  readonly tableName: string;
  readonly qualifier: string;
  readonly columns: readonly Column[];
  readonly filter: ScanFilter;
  readonly collectPartitions?: () => boolean;
  readonly scanRowsLimited?: boolean;
}

function estimateScan(
  provider: TableProvider,
  filter: ScanFilter,
): number | undefined {
  const estimated = provider.estimatedRows;
  if (!estimated) {
    return estimated;
  }
  if (filter.kind === 'exact' && provider.exactColumnPredicates) {
    return estimateScanFilterRows(estimated, provider.columns, [
      filter.predicate,
    ]);
  }
  if (filter.kind === 'partial' && filter.enforced?.length) {
    return estimateScanFilterRows(
      estimated,
      provider.columns,
      filter.enforced,
      true,
    );
  }
  return estimated;
}

function scanPredicate(
  requested: readonly Column[],
  where: ScanPredicate | undefined,
  filters?: RuntimeFilters,
): ScanPredicate | undefined {
  const predicates = (filters ?? []).map(
    ({ column, values }): ScanPredicate => ({
      op: 'in',
      column: [
        requireValue(requested[column], 'Missing runtime filter column').name,
      ],
      values,
    }),
  );
  if (where) {
    predicates.push(where);
  }
  return predicates.length > 1 ? { op: 'and', predicates } : predicates[0];
}

function countScan(
  provider: TableProvider,
  plan: PlanStep,
  where: ScanPredicate | undefined,
): ReadCount {
  return async (signal) => {
    const telemetry = scanTelemetry(plan, signal);
    const countRows = requireValue(
      provider.countRows,
      'Missing row count reader',
    );
    if (!telemetry) {
      return countRows.call(provider, { where, signal });
    }
    const input = measureRows(
      plan,
      (async function* () {
        yield await countRows.call(provider, { where, signal, telemetry });
      })(),
      signal,
    );
    for await (const count of input) {
      return count;
    }
    const message = 'Count scan did not return a result';
    throw new SqlError('INTERNAL_ERROR', message);
  };
}

export function lowerScan({
  provider,
  tableName,
  qualifier,
  columns,
  filter,
  collectPartitions,
  scanRowsLimited,
}: ScanPlan): {
  relation: Relation;
  countRows?: ReadCount;
} {
  const where = filter.kind === 'none' ? undefined : filter.predicate;
  const estimatedRows = estimateScan(provider, filter);
  function scan(requested: readonly Column[]): Relation {
    const names = requested.map(({ name }) => name).join(', ');
    const detail = `${tableName} [${names}]`;
    const plan = {
      operator: 'Scan',
      detail: where ? `${detail} WHERE ${explainPredicate(where)}` : detail,
    };
    async function* columnBatches(
      signal?: AbortSignal,
      runtimeFilters?: RuntimeFilters,
    ): AsyncGenerator<ColumnBatch, void, unknown> {
      const telemetry = scanTelemetry(plan, signal);
      const predicate = scanPredicate(
        requested,
        where,
        provider.supportsPredicatePushdown ? runtimeFilters : undefined,
      );
      const request = {
        columns: requested,
        ...(predicate && { where: predicate }),
        signal,
        ...(telemetry && { telemetry }),
        ...(!scanRowsLimited && !workingMemory(signal) &&
          provider.runColumnPartitions &&
          collectPartitions?.() && { collectPartitions: true }),
      };
      for await (const { rowCount, vectors } of provider.scan(request)) {
        signal?.throwIfAborted();
        if (vectors.length !== requested.length) {
          const message = `${tableName} returned a batch of the wrong width`;
          throw new SqlError('INVALID_RESPONSE', message);
        }
        if (!Number.isSafeInteger(rowCount) || rowCount < 0) {
          const message = `${tableName} returned an invalid batch row count`;
          throw new SqlError('INVALID_RESPONSE', message);
        }
        if (scanRowsLimited) {
          recordScannedRows(signal, rowCount);
        }
        yield { rowCount, vectors };
      }
    }
    const batches = (signal?: AbortSignal, runtimeFilters?: RuntimeFilters) =>
      materializeColumnBatches(columnBatches(signal, runtimeFilters), signal);
    return profiled({
      columns: requested.map((column) => ({ ...column, qualifier })),
      estimatedRows,
      supportsRuntimeFilter: provider.supportsPredicatePushdown,
      exposesDecimalCoefficients: provider.exposesDecimalCoefficients,
      plan,
      rows: (signal, runtimeFilters) =>
        flattenBatches(batches(signal, runtimeFilters), signal),
      batches,
      columnBatches: (signal, runtimeFilters) =>
        measureColumnBatches(
          plan, columnBatches(signal, runtimeFilters), signal,
        ),
      projectSlots: (slots) =>
        scan(
          slots.map((slot) =>
            requireValue(requested[slot], 'Missing projected column'),
          ),
        ),
      ...(!scanRowsLimited && provider.exposesDecimalCoefficients &&
        provider.runColumnPartitions && {
          runColumnPartitions<T>(
            program: URL,
            input: unknown,
            signal?: AbortSignal,
            profileSteps?: readonly PlanStep[],
          ) {
            if (workingMemory(signal)) {
              return Promise.resolve(undefined);
            }
            const runPartitions = requireValue(
              provider.runColumnPartitions,
              'Missing column partition runner',
            ).bind(provider);
            return measurePartitionScan(
              plan, profileSteps, signal, (telemetry) => runPartitions<T>(
                { columns: requested, where, signal, telemetry },
                program,
                input,
              ),
            );
          },
        }),
    });
  }
  const relation = scan(columns);
  if (scanRowsLimited || filter.kind === 'partial' || !provider.countRows) {
    return { relation };
  }
  return { relation, countRows: countScan(provider, relation.plan, where) };
}

export function singleRow(): Relation {
  return profiled({
    columns: [],
    estimatedRows: 1,
    plan: { operator: 'Values' },
    async *rows() {
      yield [];
    },
  });
}
