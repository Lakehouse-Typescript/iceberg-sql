import { invalidArgument } from '../shared/errors.ts';
import type { SqlRow, SqlType, SqlValue } from '../values/values.ts';
import type { IcebergPredicate, ScanPredicate } from './scan-predicate.ts';
import type {
  IcebergMetadataTable,
} from '../iceberg/scan/metadata-table-source.ts';
import type {
  IcebergSchema, IcebergSnapshotMetadata,
} from '../iceberg/table-metadata.ts';
import type { MutationRequest } from '../session/mutation.ts';
import type { TableAction } from '../iceberg/write/table-command.ts';
import { bindStructOrder } from '../values/struct-order.ts';
import { requireValue } from '../shared/require-value.ts';

const defaultMemoryTableBatchSize = 4_096;

export interface Column {
  readonly name: string;
  readonly type: SqlType;
  readonly hidden?: boolean | undefined;
  readonly nullable?: boolean;
  readonly hasWriteDefault?: true;
  readonly distinctValues?: number | undefined;
  readonly icebergType?: string | undefined;
  readonly icebergFieldType?: IcebergNestedType | undefined;
}

export interface ColumnVector {
  get(index: number): SqlValue;
  decimalCoefficient?(index: number): bigint | null;
}

export interface ColumnBatch {
  readonly rowCount: number;
  readonly vectors: readonly ColumnVector[];
}

export interface ScanRequest {
  readonly columns: readonly Column[];
  readonly where?: ScanPredicate | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly telemetry?: ScanTelemetry | undefined;
  readonly collectPartitions?: boolean;
}

export interface ScanTelemetry {
  readonly readObserver: (path: string, bytes: number) => void;
  readonly dataFileObserver: (path: string) => void;
  readonly metricsReporter: (report: {
    skippedDataFiles: number;
    skippedDataFilesInManifests?: number;
    unknownPrunedDataFiles?: true;
  }) => void;
  readonly partitionRows?: (rows: bigint) => void;
}

export interface TableProvider {
  readonly columns: readonly Column[];
  readonly estimatedRows?: number | undefined;
  /** Captures the provider view that a query should read for its statement. */
  snapshotForStatement?(): TableProvider;
  readonly supportsPredicatePushdown?: boolean;
  readonly supportsBranchWrites?: boolean;
  readonly exactColumnPredicates?: boolean | undefined;
  readonly exposesDecimalCoefficients?: boolean;
  scan(request: ScanRequest): AsyncIterable<ColumnBatch, unknown, unknown>;
  runColumnPartitions?<T>(
    request: ScanRequest,
    program: URL,
    input: unknown,
  ): Promise<readonly T[] | undefined>;
  /** Counts visible rows that satisfy the requested predicate exactly. */
  countRows?(request: CountRequest): Promise<bigint>;
  atSnapshot?(selection: IcebergSnapshotSelection): TableProvider;
  snapshotRange?(
    kind: 'changes' | 'appends',
    options: IcebergRangeRead,
  ): TableProvider;
  metadataTable?(name: IcebergMetadataTable): TableProvider | undefined;
  append?(request: AppendRequest): Promise<AppendResult>;
  replacePartitions?(request: AppendRequest): Promise<AppendResult>;
  mutate?(request: MutationRequest): Promise<MutationResult>;
  manage?(
    action: TableAction,
    parameters: SqlRow,
    signal?: AbortSignal,
  ): Promise<TableCommandResult>;
}

export type CountRequest = Omit<ScanRequest, 'columns' | 'collectPartitions'>;

export interface AppendRequest {
  readonly columns: readonly Column[];
  readonly sourceColumns?: readonly Column[] | undefined;
  readonly rows: AsyncIterable<SqlRow, unknown, unknown>;
  readonly overwriteByRowFilter?: IcebergPredicate | true | undefined;
  readonly staticPartitionColumns?: readonly string[] | undefined;
  readonly partitionSpecColumns?: readonly string[] | undefined;
  readonly branch?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AppendResult {
  readonly rowsWritten: bigint;
  readonly metadataLocation?: string | undefined;
}

export interface MutationResult {
  readonly rowsAffected?: bigint | undefined;
  readonly metadataLocation?: string | undefined;
}

export interface TableCommandResult {
  readonly status?: 'applied' | 'skipped';
  readonly metadataLocation?: string | undefined;
}

export function columnVector(values: ArrayLike<SqlValue>): ColumnVector {
  return {
    get: (index) => requireValue(values[index], 'Missing column value'),
  };
}

export function memoryTable(
  columns: readonly Column[],
  rows: readonly SqlRow[],
  batchSize = defaultMemoryTableBatchSize,
): TableProvider {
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
  return {
    columns,
    estimatedRows: rows.length,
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
