import { date, decimal, isDate, isDecimal } from './values.ts';
import type { SqlRow, SqlType, SqlValue } from './values.ts';

export interface Column {
  readonly name: string;
  readonly type: SqlType;
  readonly nullable?: boolean;
  readonly distinctValues?: number;
}

export interface ColumnVector {
  get(index: number): SqlValue;
}

export interface ColumnBatch {
  readonly rowCount: number;
  readonly vectors: readonly ColumnVector[];
}

export interface ScanRequest {
  readonly columns: readonly Column[];
  readonly signal?: AbortSignal;
}

export interface TableProvider {
  readonly columns: readonly Column[];
  readonly estimatedRows?: number;
  scan(request: ScanRequest): AsyncIterable<ColumnBatch>;
  append?(request: AppendRequest): Promise<AppendResult>;
}

export interface AppendRequest {
  readonly columns: readonly Column[];
  readonly rows: AsyncIterable<SqlRow>;
  readonly signal?: AbortSignal;
}

export interface AppendResult {
  readonly rowsWritten: bigint;
  readonly metadataLocation?: string;
}

export function columnVector(values: ArrayLike<SqlValue>): ColumnVector {
  return { get: (index) => values[index] };
}

export function memoryTable(columns: readonly Column[], rows: readonly SqlRow[], batchSize = 4_096): TableProvider {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error('Batch size must be a positive integer');
  const positions = new Map(columns.map(({ name }, index) => [name, index]));
  if (positions.size !== columns.length) throw new Error('Table column names must be unique');
  if (rows.some((row) => row.length !== columns.length)) throw new Error('Row width differs from the table schema');
  return {
    columns,
    estimatedRows: rows.length,
    async *scan({ columns: requested, signal }) {
      const projection = requested.map(({ name }) => positions.get(name)!);
      for (let start = 0; start < rows.length; start += batchSize) {
        signal?.throwIfAborted();
        const offset = start;
        yield {
          rowCount: Math.min(batchSize, rows.length - start),
          vectors: projection.map((column) => ({ get: (row) => rows[offset + row][column] })),
        };
      }
    },
  };
}

export interface IcebergField {
  readonly name: string;
  readonly type: string | { readonly type: string };
  readonly required?: boolean;
  readonly distinctValues?: number;
}

export interface IcebergScanOptions {
  readonly columns: readonly string[];
  readonly signal?: AbortSignal;
  readonly snapshotId?: number | bigint;
  readonly ref?: string;
  readonly asOf?: Date | number | bigint;
}

export interface IcebergScanTable {
  scanColumns(options: IcebergScanOptions): AsyncIterable<{
    readonly rowCount: number;
    readonly columns: Readonly<Record<string, ArrayLike<unknown>>>;
  }>;
}

export interface IcebergSourceOptions extends Omit<IcebergScanOptions, 'columns' | 'signal'> {
  readonly estimatedRows?: number;
}

function icebergColumnType(declared: IcebergField['type']): SqlType {
  const type = typeof declared === 'string' ? declared : declared.type;
  if (type.startsWith('decimal(')) return 'decimal';
  switch (type) {
    case 'int': return 'integer';
    case 'long': return 'bigint';
    case 'float':
    case 'double': return 'double';
    case 'date':
    case 'boolean':
    case 'string': return type;
    default: throw new Error(`Unsupported Iceberg SQL type: ${type}`);
  }
}

function convertIcebergValue(name: string, type: SqlType, value: unknown): SqlValue {
  if (value === null) return null;
  if (type === 'date' && typeof value === 'number') return date(value);
  if (type === 'decimal' && typeof value === 'string') return decimal(value);
  if (type === 'bigint') {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  }
  if (type === 'boolean' && typeof value === 'boolean' || type === 'string' && typeof value === 'string') return value;
  if ((type === 'integer' || type === 'double') && typeof value === 'number') return value;
  throw new Error(`Iceberg column ${name} returned an invalid ${type} value`);
}

export function icebergSource(table: IcebergScanTable, fields: readonly IcebergField[], options: IcebergSourceOptions = {}): TableProvider {
  const { estimatedRows, ...snapshot } = options;
  const columns = fields.map(({ name, type, required, distinctValues }) => ({
    name, type: icebergColumnType(type), nullable: required !== true, distinctValues,
  }));
  return {
    columns,
    estimatedRows,
    async *scan({ columns: requested, signal }) {
      for await (const batch of table.scanColumns({ ...snapshot, columns: requested.map(({ name }) => name), signal })) {
        signal?.throwIfAborted();
        yield {
          rowCount: batch.rowCount,
          vectors: requested.map(({ name, type }) => {
            const values = batch.columns[name];
            if (!values) throw new Error(`Iceberg scan omitted column ${name}`);
            return { get: (row) => convertIcebergValue(name, type, values[row]) };
          }),
        };
      }
    },
  };
}

export function valueType(value: SqlValue): SqlType {
  if (value === null) return 'unknown';
  if (isDate(value)) return 'date';
  if (isDecimal(value)) return 'decimal';
  if (typeof value === 'number') return Number.isSafeInteger(value) ? 'integer' : 'double';
  if (typeof value === 'bigint') return 'bigint';
  if (typeof value === 'boolean') return 'boolean';
  return 'string';
}
