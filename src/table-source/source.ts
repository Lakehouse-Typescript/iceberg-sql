import type {
  PartitionAggregation, PartitionGroup, PartitionTopN, ScanTelemetry,
  PartitionJoinInput,
} from 'spark-typescript/execution';
import {
  columnVector as vector,
  type ColumnVector as Vector,
  type ColumnarBatch,
} from 'spark-typescript/columnar';
export type { ScanTelemetry } from 'spark-typescript/execution';
import { invalidArgument, SqlError } from '../shared/errors.ts';
import type { SqlRow, SqlType, SqlValue } from '../values/values.ts';
import type { IcebergPredicate, ScanPredicate } from './scan-predicate.ts';
import type {
  IcebergMetadataTable,
} from '../iceberg/scan/metadata-table-source.ts';
import type {
  IcebergSchema, IcebergSnapshotMetadata,
} from '../iceberg/table-metadata.ts';
import type { MutationRequest } from '../session/mutation.ts';
import type { TableAction } from '../table-action.ts';
import { bindStructOrder } from '../values/struct-order.ts';
import { requireValue } from '../shared/require-value.ts';
import { valueBytes } from '../runtime/working-memory.ts';
import { memoryEstimateBytes } from '../runtime/memory-estimates.ts';

const defaultMemoryTableBatchSize = 4_096;

export interface Column {
  readonly name: string;
  readonly type: SqlType;
  readonly hidden?: boolean | undefined;
  readonly nullable?: boolean | undefined;
  readonly distinctValues?: number | undefined;
}

/** Iceberg storage metadata carried alongside a SQL column. */
export interface IcebergColumn extends Column {
  readonly hasWriteDefault?: boolean | undefined;
  readonly icebergType?: string | undefined;
  readonly icebergFieldType?: IcebergNestedType | undefined;
}

/** Internal column shape used to preserve storage metadata through a query. */
export type EngineColumn = Column &
  Pick<IcebergColumn, 'hasWriteDefault' | 'icebergType' | 'icebergFieldType'>;

export type ColumnVector = Vector<SqlValue>;
export type SqlColumnBatch = ColumnarBatch<SqlValue>;

export interface ScanRequest {
  /** Stable partition candidates for a final global ranking on the driver. */
  readonly partitionTopN?: PartitionTopN;
  readonly columns: readonly Column[];
  readonly where?: ScanPredicate | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly telemetry?: ScanTelemetry | undefined;
  readonly collectPartitions?: boolean;
}

/** Minimum contract for a table that can be registered with a SQL session. */
export interface TableProvider {
  readonly columns: readonly Column[];
  scan(request: ScanRequest): AsyncIterable<SqlColumnBatch, unknown, unknown>;
}

/** Optional capabilities that help the query planner run scans efficiently. */
export interface TableProviderOptimizationCapabilities {
  joinInput?(
    request: ScanRequest, keys: readonly number[],
  ): PartitionJoinInput | undefined;
  aggregatePartitions?(
    request: ScanRequest, plan: PartitionAggregation,
  ): AsyncIterable<PartitionGroup, unknown, unknown> | undefined;
  readonly supportsPartitionTopN?: boolean | undefined;
  readonly supportsPartitionFilter?: boolean | undefined;
  readonly estimatedRows?: number | undefined;
  /** Retained bytes per column across the unfiltered table, in schema order.
   * An undefined entry means the size of that column is unknown. */
  readonly estimatedColumnBytes?: readonly (number | undefined)[] | undefined;
  readonly supportsPredicatePushdown?: boolean | undefined;
  readonly exactColumnPredicates?: boolean | undefined;
  readonly exposesDecimalCoefficients?: boolean | undefined;
  runColumnPartitions?<T>(
    request: ScanRequest,
    program: URL,
    input: unknown,
  ): Promise<readonly T[] | undefined>;
  /** Counts visible rows that satisfy the requested predicate exactly. */
  countRows?(request: CountRequest): Promise<bigint>;
}

/** Optional capabilities for selected snapshots and Iceberg metadata. */
export interface TableProviderSnapshotCapabilities<
  SnapshotProvider extends TableProvider = TableProvider,
> {
  /** Captures the provider view that a query should read for its statement. */
  snapshotForStatement?(): SnapshotProvider;
  atSnapshot?(
    selection: IcebergSnapshotSelection,
  ): SnapshotProvider;
  snapshotRange?(
    kind: 'changes' | 'appends',
    options: IcebergRangeRead,
  ): SnapshotProvider;
  metadataTable?(
    name: IcebergMetadataTable,
  ): SnapshotProvider | undefined;
}

/** Optional capabilities for writing to and managing a table. */
export interface TableProviderWriteCapabilities {
  readonly supportsBranchWrites?: boolean | undefined;
  append?(request: AppendRequest): Promise<AppendResult>;
  replacePartitions?(request: AppendRequest): Promise<AppendResult>;
  mutate?(request: MutationRequest): Promise<MutationResult>;
  manage?(
    action: TableAction,
    parameters: SqlRow,
    signal?: AbortSignal,
  ): Promise<TableCommandResult>;
}

/** Complete provider shape for adapters that implement extra SQL features. */
export interface TableProviderWithCapabilities
  extends TableProvider,
    TableProviderOptimizationCapabilities,
    TableProviderSnapshotCapabilities,
    TableProviderWriteCapabilities {}

/** Provider returned by the Iceberg read adapter. */
export interface IcebergTableProvider
  extends TableProvider,
    TableProviderOptimizationCapabilities,
    TableProviderSnapshotCapabilities<IcebergTableProvider> {
  readonly columns: readonly IcebergColumn[];
}

/** Provider returned by the Iceberg write adapter. */
export interface WritableIcebergTableProvider
  extends IcebergTableProvider, TableProviderWriteCapabilities {}

/** Internal provider shape used after registration. */
export type RuntimeTableProvider =
  Omit<TableProviderWithCapabilities, 'columns'> & {
  readonly columns: readonly EngineColumn[];
};

export type CountRequest = Omit<ScanRequest, 'columns' | 'collectPartitions'>;

export interface AppendRequest {
  readonly columns: readonly IcebergColumn[];
  readonly sourceColumns?: readonly IcebergColumn[] | undefined;
  readonly rows: AsyncIterable<SqlRow, unknown, unknown>;
  readonly overwriteByRowFilter?: IcebergPredicate | true | undefined;
  readonly staticPartitionColumns?: readonly string[] | undefined;
  readonly partitionSpecColumns?: readonly string[] | undefined;
  readonly branch?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AppendResult {
  readonly rowsWritten: bigint;
  readonly snapshotId?: bigint | undefined;
  readonly metadataLocation?: string | undefined;
}

export interface MutationResult {
  readonly rowsAffected?: bigint | undefined;
  readonly snapshotId?: bigint | undefined;
  readonly metadataLocation?: string | undefined;
}

export interface TableCommandResult {
  readonly status?: 'applied' | 'skipped';
  readonly metadataLocation?: string | undefined;
  readonly orphanFileCleanup?: import(
    '../iceberg/write/table-command.ts'
  ).RemoveOrphanFilesResult | undefined;
}

export function columnVector(values: ArrayLike<SqlValue>): ColumnVector {
  return vector(values, () =>
    new SqlError('INTERNAL_ERROR', 'Missing column value'),
  );
}

export function memorySource(
  columns: readonly IcebergColumn[],
  rows: readonly SqlRow[],
  batchSize = defaultMemoryTableBatchSize,
): TableProvider & {
  readonly columns: readonly IcebergColumn[];
  readonly estimatedRows: number;
  readonly estimatedColumnBytes: readonly number[];
} {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw invalidArgument('Batch size must be a positive integer');
  }
  const positions = new Map(columns.map(({ name }, index) => [name, index]));
  if (positions.size !== columns.length) {
    throw invalidArgument('Table column names must be unique');
  }
  if (rows.some((row) => row.length !== columns.length)) {
    throw invalidArgument('Row width differs from the table schema');
  }
  const orders = columns.map(({ icebergFieldType }) =>
    bindStructOrder(icebergFieldType),
  );
  let columnBytes: readonly number[] | undefined;
  return {
    columns,
    estimatedRows: rows.length,
    get estimatedColumnBytes() {
      if (!columnBytes) {
        const sizes = columns.map(() => 0);
        for (const row of rows) {
          for (let index = 0; index < row.length; index++) {
            const value = requireValue(row[index], 'Missing column value');
            sizes[index] = (sizes[index] ?? 0) +
              memoryEstimateBytes.valueSlot + valueBytes(value);
          }
        }
        columnBytes = sizes;
      }
      return columnBytes;
    },
    async *scan({ columns: requested, signal }) {
      const projection = requested.map(({ name }) =>
        requireValue(positions.get(name), `Unknown column ${name}`),
      );
      for (let start = 0; start < rows.length; start += batchSize) {
        signal?.throwIfAborted();
        const offset = start;
        yield {
          rowCount: Math.min(batchSize, rows.length - start),
          vectors: projection.map((column) => ({
            get(index) {
              const row = requireValue(rows[offset + index], 'Missing row');
              const value = requireValue(row[column], 'Missing column value');
              const order = orders[column];
              return order ? order(value) : value;
            },
          })),
        };
      }
    },
  };
}

/** @deprecated Use `memorySource()` for in-memory table providers. */
export function memoryTable(
  columns: readonly IcebergColumn[],
  rows: readonly SqlRow[],
  batchSize = defaultMemoryTableBatchSize,
) {
  return memorySource(columns, rows, batchSize);
}

export type IcebergNestedType =
  | { readonly type: 'struct'; readonly fields: readonly IcebergField[] }
  | {
      readonly type: 'list';
      readonly element: IcebergFieldType;
      readonly 'element-required'?: boolean;
    }
  | {
      readonly type: 'map';
      readonly key: IcebergFieldType;
      readonly value: IcebergFieldType;
      readonly 'value-required'?: boolean;
    };
export type IcebergFieldType =
  | string
  | IcebergNestedType
  | { readonly type: string };

export interface IcebergField {
  readonly id?: number;
  readonly name: string;
  readonly type: IcebergFieldType;
  readonly required?: boolean | undefined;
  readonly 'write-default'?: unknown;
  readonly distinctValues?: number;
}

export interface IcebergSnapshotSelection {
  readonly snapshotId?: number | bigint;
  readonly ref?: string;
  /**
   * The quoted text of `VERSION AS OF '<digits>'`. When no snapshot has
   * `snapshotId`, a branch or tag with this name is read instead, so tags
   * named like dates (`'20241231'`) resolve.
   */
  readonly versionName?: string;
  readonly asOf?: Date | number | bigint;
  readonly useSnapshotSchema?: boolean;
}

export interface IcebergCountOptions
  extends IcebergSnapshotSelection,
    Partial<ScanTelemetry> {
  readonly where?: IcebergPredicate | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface IcebergScanOptions extends IcebergCountOptions {
  readonly columns: readonly string[];
  readonly decimalRepresentation?: 'coefficient';
}

export interface IcebergRangeRead {
  readonly fromSnapshotExclusive: bigint | string;
  readonly toSnapshot: bigint | string;
  readonly computeUpdates?: boolean;
}

export interface IcebergRangeScanOptions extends IcebergRangeRead {
  readonly columns: readonly string[];
  readonly signal?: AbortSignal | undefined;
}

export interface IcebergChange {
  readonly row: Readonly<Record<string, unknown>>;
  readonly type: 'INSERT' | 'DELETE' | 'UPDATE_BEFORE' | 'UPDATE_AFTER';
  readonly snapshotId: bigint;
  readonly ordinal: number;
}

export interface IcebergColumnBatch {
  readonly rowCount: number;
  readonly columns: Readonly<Record<string, ArrayLike<unknown>>>;
}

export interface IcebergScanTable {
  readonly exactColumnPredicates?: boolean;
  readonly schema?: IcebergSchema;
  readonly metadata?: IcebergSnapshotMetadata | undefined;
  scanColumns(
    options: IcebergScanOptions,
  ): AsyncIterable<IcebergColumnBatch, unknown, unknown>;
  runLocalColumnPartitions?<T>(
    options: IcebergScanOptions,
    program: URL,
    input: unknown,
    observers?: ScanTelemetry,
  ): Promise<readonly T[] | undefined>;
  countRows?(options?: IcebergCountOptions): Promise<bigint>;
  scanAppends?(
    options: IcebergRangeScanOptions,
  ): AsyncIterable<Readonly<Record<string, unknown>>, unknown, unknown>;
  scanChanges?(
    options: IcebergRangeScanOptions,
  ): AsyncIterable<IcebergChange, unknown, unknown>;
  scanMetadata?(
    name: IcebergMetadataTable,
    options?: IcebergSnapshotSelection & { signal?: AbortSignal | undefined },
  ): AsyncIterable<object, unknown, unknown>;
}

export interface IcebergSourceOptions extends IcebergSnapshotSelection {
  readonly estimatedRows?: number | undefined;
  readonly fields?: readonly IcebergField[] | undefined;
}
