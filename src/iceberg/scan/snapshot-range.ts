import { invalidArgument, SqlError } from '../../shared/errors.ts';
import type {
  IcebergColumnBatch,
  IcebergField,
  IcebergRangeRead,
  IcebergRangeScanOptions,
  IcebergScanTable,
} from '../../table-source/source.ts';
import { icebergScanBatchSize } from './scan-policy.ts';

type NativeRow = Readonly<Record<string, unknown>>;
type ReadRange = (
  settings: IcebergRangeScanOptions,
) => AsyncIterable<NativeRow, unknown, unknown>;

const changeFields: readonly IcebergField[] = [
  { name: '_change_type', type: 'string', required: true },
  { name: '_commit_snapshot_id', type: 'long', required: true },
  { name: '_change_ordinal', type: 'long', required: true },
];

function readRange(
  table: IcebergScanTable,
  kind: 'changes' | 'appends',
): ReadRange {
  if (kind === 'appends') {
    if (!table.scanAppends) {
      throw new SqlError(
        'UNSUPPORTED_FEATURE',
        'This Iceberg table does not support TABLE_APPENDS',
      );
    }
    return table.scanAppends.bind(table);
  }
  const scanChanges = table.scanChanges?.bind(table);
  if (!scanChanges) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'This Iceberg table does not support TABLE_CHANGES',
    );
  }
  return async function* (settings) {
    for await (const change of scanChanges(settings)) {
      yield {
        ...change.row,
        _change_type: change.type,
        _commit_snapshot_id: change.snapshotId,
        _change_ordinal: change.ordinal,
      };
    }
  };
}

function validateRange(table: IcebergScanTable, range: IcebergRangeRead) {
  const snapshots = table.metadata?.snapshots;
  if (!snapshots) {
    return;
  }
  for (const endpoint of [range.fromSnapshotExclusive, range.toSnapshot]) {
    if (
      typeof endpoint === 'bigint' &&
      !snapshots.some(({ 'snapshot-id': id }) => BigInt(id) === endpoint)
    ) {
      throw new SqlError(
        'SNAPSHOT_NOT_FOUND',
        `Snapshot ${endpoint} is unknown or has expired`,
      );
    }
  }
}

async function* rangeBatches(
  records: AsyncIterable<NativeRow, unknown, unknown>,
  columns: readonly string[],
  signal: AbortSignal | undefined,
): AsyncGenerator<IcebergColumnBatch, void, unknown> {
  let rows: NativeRow[] = [];
  const batch = () => ({
    rowCount: rows.length,
    columns: Object.fromEntries(
      columns.map((name) => [name, rows.map((row) => row[name])]),
    ),
  });
  for await (const row of records) {
    signal?.throwIfAborted();
    rows.push(row);
    if (rows.length === icebergScanBatchSize) {
      yield batch();
      rows = [];
    }
  }
  if (rows.length) {
    yield batch();
  }
}

export function snapshotRangeTable(
  table: IcebergScanTable,
  fields: readonly IcebergField[],
  kind: 'changes' | 'appends',
  range: IcebergRangeRead,
): { table: IcebergScanTable; fields: readonly IcebergField[] } {
  const read = readRange(table, kind);
  const extra = kind === 'changes' ? changeFields : [];
  const names = new Set(fields.map(({ name }) => name));
  if (extra.some(({ name }) => names.has(name))) {
    throw invalidArgument(
      'An Iceberg field has a reserved changelog column name',
    );
  }
  validateRange(table, range);
  return {
    fields: [...fields, ...extra],
    table: {
      scanColumns({ columns, signal }) {
        const records = read({
          ...range,
          columns: columns.filter((name) => names.has(name)),
          signal,
        });
        return rangeBatches(records, columns, signal);
      },
    },
  };
}
