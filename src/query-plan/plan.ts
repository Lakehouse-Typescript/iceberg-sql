import { normalizeSqlStorageError } from '../shared/errors.ts';
import type {
  Column,
  SqlColumnBatch,
  RuntimeTableProvider,
  ScanTelemetry,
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
import { requireBigint, requireValue } from '../shared/require-value.ts';
import { isAsyncIterable } from '../shared/async-iterable.ts';
import {
  hasExplicitWorkingMemoryLimit, workingMemory,
} from '../runtime/working-memory.ts';
import {
  materializeColumnBatches, streamColumnRows, scaleInputBytes,
  type PartitionJoinInput,
  type PartitionAggregation, type PartitionGroup, type PartitionTopN,
  type PlanStep,
  type RowBatch as Batch,
} from 'spark-typescript/execution';

export {
  filterBatch, forEachRow, mapBatch, transformBatches,
  flattenBatches, materializeColumnBatches, type PlanStep,
} from 'spark-typescript/execution';
import { validateScanBatches } from './scan-batches.ts';
export { isAsyncIterable };

export interface Relation {
  readonly supportsPartitionFilter?: boolean | undefined;
  joinInput?(
    keys: readonly number[], signal?: AbortSignal,
  ): PartitionJoinInput | undefined;
  aggregatePartitions?(
    plan: PartitionAggregation, signal?: AbortSignal,
  ): AsyncIterable<PartitionGroup, unknown, unknown> | undefined;
  readonly columns: readonly ScopeColumn[];
  readonly reusableRows?: boolean | undefined;
  readonly estimatedRows?: number | undefined;
  readonly estimatedBytes?: number | undefined;
  readonly plan: PlanStep;
  readonly supportsRuntimeFilter?: boolean | undefined;
  readonly exposesDecimalCoefficients?: boolean | undefined;
  readonly countRows?: ReadCount | undefined;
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
    partitionTopN?: PartitionTopN,
    access?: 'random' | 'sequential',
  ): AsyncIterable<SqlColumnBatch, unknown, unknown>;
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
  readonly numericJoinTotals?: (slot: number, signal?: AbortSignal, decimal?: {
    scale: number; maxAbsoluteSum: bigint;
  }) =>
    Promise<{ count: bigint; sum: bigint | null } | undefined>;
  readonly factorizedAggregateRows?: (
    groupingSlots: readonly number[],
    distinctSlot: number,
    signal?: AbortSignal,
  ) => AsyncIterable<SqlRow, unknown, unknown> | undefined;
  /** Computes grouped COUNT(*) and COUNT(DISTINCT ...) join summaries. */
  readonly factorizedNumericGroups?: (
    groupingSlots: readonly number[], valueSlot: number,
    decimal: { scale: number; maxAbsoluteSum: bigint } | undefined,
    signal?: AbortSignal,
  ) => AsyncIterable<FactorizedNumericGroup, unknown, unknown> | undefined;
  /** Computes grouped COUNT(*) over an equijoin from input summaries. */
  readonly factorizedCountGroups?: (
    groupingSlots: readonly number[],
    signal?: AbortSignal,
  ) => AsyncIterable<FactorizedAggregateGroup, unknown, unknown> | undefined;
  readonly factorizedAggregateGroups?: (
    groupingSlots: readonly number[],
    distinctSlot: number,
    signal?: AbortSignal,
  ) => AsyncIterable<FactorizedAggregateGroup, unknown, unknown> | undefined;
  emptyAggregate?(groupKeys?: SqlRow): SqlRow;
}

export interface FactorizedNumericGroup {
  readonly row: SqlRow;
  readonly rowCount: bigint;
  readonly sum: SqlValue;
}

export interface FactorizedAggregateGroup {
  readonly row: SqlRow;
  readonly rowCount: bigint;
  readonly distinctCount: bigint;
}

export type RowBatch<Input = SqlRow> = Batch<Input>;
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
  readonly provider: RuntimeTableProvider;
  readonly tableName: string;
  readonly qualifier: string;
  readonly columns: readonly Column[];
  readonly filter: ScanFilter;
  readonly collectPartitions?: () => boolean;
  readonly scanRowsLimited?: boolean;
}

function withScanBytes(
  relation: Relation, provider: RuntimeTableProvider,
    columns: readonly Column[],
  rows: number | undefined,
): Relation {
  return Object.defineProperty(relation, 'estimatedBytes', {
    enumerable: true,
    get: () => estimateScanBytes(provider, columns, rows),
  });
}

function estimateScanBytes(
  provider: RuntimeTableProvider,
    columns: readonly Column[], rows: number | undefined,
): number | undefined {
  const sizes = provider.estimatedColumnBytes;
  const total = provider.estimatedRows;
  if (!sizes || rows === undefined || total === undefined ||
    !Number.isFinite(total) || total < 0) {
    return;
  }
  const positions =
    new Map(provider.columns.map((column, index) => [column.name, index]));
  let bytes = total * 32;
  for (const column of columns) {
    const index = positions.get(column.name);
    const size = index === undefined ? undefined : sizes[index];
    if (size === undefined || !Number.isFinite(size) || size < 0) {return;}
    bytes += size;
  }
  return scaleInputBytes({ estimatedRows: total, estimatedBytes: bytes }, rows);
}

function estimateScan(
  provider: RuntimeTableProvider,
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
  provider: RuntimeTableProvider,
  plan: PlanStep,
  where: ScanPredicate | undefined,
): ReadCount {
  return async (signal) => {
    const telemetry = scanTelemetry(plan, signal);
    const countRows = requireValue(
      provider.countRows,
      'Missing row count reader',
    );
    const readCount = async (
      activeTelemetry?: ScanTelemetry,
    ): Promise<bigint> => {
      try {
        return await countRows.call(provider, {
          where,
          signal,
          ...(activeTelemetry && { telemetry: activeTelemetry }),
        });
      } catch (error) {
        if (signal?.aborted) {signal.throwIfAborted();}
        throw normalizeSqlStorageError(error);
      }
    };
    if (!telemetry) {
      return readCount();
    }
    const input = measureRows(
      plan,
      (async function* () {
        yield await readCount(telemetry);
      })(),
      signal,
    );
    const iterator = input[Symbol.asyncIterator]();
    const count = requireBigint((await iterator.next()).value);
    await iterator.return?.();
    return count;
  };
}

function joinReader(
  provider: RuntimeTableProvider, columns: readonly Column[], plan: PlanStep,
): NonNullable<Relation['joinInput']> {
  return (keys, signal) =>
    scanTelemetry(plan, signal) || hasExplicitWorkingMemoryLimit(signal)
      ? undefined
      : provider.joinInput?.({ columns, signal }, keys);
}

function partitionReader(
  provider: RuntimeTableProvider, columns: readonly Column[], plan: PlanStep,
): NonNullable<Relation['aggregatePartitions']> {
  return (aggregation, signal) =>
    scanTelemetry(plan, signal) || hasExplicitWorkingMemoryLimit(signal)
      ? undefined
      : provider.aggregatePartitions?.({ columns, signal }, aggregation);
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
      partitionTopN?: PartitionTopN,
    ): AsyncGenerator<SqlColumnBatch, void, unknown> {
      const telemetry = scanTelemetry(plan, signal);
      const predicate = scanPredicate(
        requested,
        where,
        provider.supportsPredicatePushdown ? runtimeFilters : undefined,
      );
      const request = {
        columns: requested,
        ...(partitionTopN && provider.supportsPartitionTopN &&
          !predicate && !scanRowsLimited && !telemetry &&
          !hasExplicitWorkingMemoryLimit(signal) && { partitionTopN }),
        ...(predicate && { where: predicate }),
        signal,
        ...(telemetry && { telemetry }),
        ...(!scanRowsLimited && !workingMemory(signal) &&
          provider.runColumnPartitions &&
          collectPartitions?.() && { collectPartitions: true }),
      };
      yield* validateScanBatches(provider.scan(request), {
        tableName,
        columnCount: requested.length,
        ...(signal && { signal }),
        scanRowsLimited: scanRowsLimited ?? false,
      });
    }
    const batches = (signal?: AbortSignal, runtimeFilters?: RuntimeFilters) =>
      materializeColumnBatches(
        columnBatches(signal, runtimeFilters), signal, 0, Infinity,
        workingMemory(signal),
      );
    return withScanBytes(profiled({
      ...(!where && !scanRowsLimited && provider.joinInput && {
        joinInput: joinReader(provider, requested, plan),
      }),
      ...(!where && !scanRowsLimited && provider.aggregatePartitions && {
        aggregatePartitions: partitionReader(provider, requested, plan),
      }),
      supportsPartitionFilter: provider.supportsPartitionFilter,
      columns: requested.map((column) => ({ ...column, qualifier })),
      estimatedRows,
      supportsRuntimeFilter: provider.supportsPredicatePushdown,
      exposesDecimalCoefficients: provider.exposesDecimalCoefficients,
      plan,
      rows: (signal, runtimeFilters) =>
        streamColumnRows(columnBatches(signal, runtimeFilters), signal),
      batches,
      columnBatches: (signal, runtimeFilters, partitionTopN) =>
        measureColumnBatches(
          plan, columnBatches(signal, runtimeFilters, partitionTopN), signal,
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
              plan, profileSteps, signal, async (telemetry) => {
                try {
                  return await runPartitions<T>(
                    { columns: requested, where, signal, telemetry },
                    program,
                    input,
                  );
                } catch (error) {
                  if (signal?.aborted) {signal.throwIfAborted();}
                  throw normalizeSqlStorageError(error);
                }
              },
            );
          },
        }),
    }), provider, requested, estimatedRows);
  }
  const relation = scan(columns);
  if (scanRowsLimited || filter.kind === 'partial' || !provider.countRows) {
    return { relation };
  }
  return { relation, countRows: countScan(provider, relation.plan, where) };
}
