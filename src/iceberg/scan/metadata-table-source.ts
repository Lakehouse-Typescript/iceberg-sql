import { SqlError } from '../../shared/errors.ts';
import { bytesToHex } from '../../shared/bytes.ts';
import { requireValue } from '../../shared/require-value.ts';
import type {
  IcebergFieldType,
  IcebergScanTable,
  IcebergSnapshotSelection,
} from '../../table-source/source.ts';
import { icebergScanBatchSize } from './scan-policy.ts';
import { partitionStructType } from './scan-metadata-columns.ts';

const files = {
  content: 'int',
  file_path: 'string',
  file_format: 'string',
  spec_id: 'int',
  partition: 'json',
  record_count: 'long',
  file_size_in_bytes: 'long',
  column_sizes: 'json',
  value_counts: 'json',
  null_value_counts: 'json',
  nan_value_counts: 'json',
  lower_bounds: {
    type: 'map',
    key: 'int',
    value: 'binary',
    'value-required': true,
  },
  upper_bounds: {
    type: 'map',
    key: 'int',
    value: 'binary',
    'value-required': true,
  },
  readable_metrics: 'json',
  split_offsets: 'json',
  equality_ids: 'json',
  sort_order_id: 'int',
  first_row_id: 'long',
  referenced_data_file: 'string',
  content_offset: 'long',
  content_size_in_bytes: 'long',
};
const manifests = {
  content: 'int',
  path: 'string',
  length: 'long',
  partition_spec_id: 'int',
  added_snapshot_id: 'long',
  added_data_files_count: 'int',
  existing_data_files_count: 'int',
  deleted_data_files_count: 'int',
  added_delete_files_count: 'int',
  existing_delete_files_count: 'int',
  deleted_delete_files_count: 'int',
  partition_summaries: 'json',
};
const entries = {
  status: 'int',
  snapshot_id: 'long',
  sequence_number: 'long',
  file_sequence_number: 'long',
  data_file: 'json',
  readable_metrics: 'json',
};
const schemas = {
  snapshots: {
    committed_at: 'timestamptz',
    snapshot_id: 'long',
    parent_id: 'long',
    operation: 'string',
    manifest_list: 'string',
    root_manifest: 'string',
    summary: 'json',
  },
  history: {
    made_current_at: 'timestamptz',
    snapshot_id: 'long',
    parent_id: 'long',
    is_current_ancestor: 'boolean',
  },
  refs: {
    name: 'string',
    type: 'string',
    snapshot_id: 'long',
    max_reference_age_in_ms: 'long',
    min_snapshots_to_keep: 'int',
    max_snapshot_age_in_ms: 'long',
  },
  metadata_log_entries: {
    timestamp: 'timestamptz',
    file: 'string',
    latest_snapshot_id: 'long',
    latest_schema_id: 'int',
    latest_sequence_number: 'long',
  },
  manifests,
  all_manifests: { ...manifests, reference_snapshot_id: 'long' },
  entries,
  all_entries: entries,
  files,
  data_files: files,
  delete_files: files,
  all_files: files,
  all_data_files: files,
  all_delete_files: files,
  partitions: {
    partition: 'json',
    spec_id: 'int',
    record_count: 'long',
    file_count: 'int',
    total_data_file_size_in_bytes: 'long',
    position_delete_record_count: 'long',
    position_delete_file_count: 'int',
    equality_delete_record_count: 'long',
    equality_delete_file_count: 'int',
    total_record_count: 'long',
    dv_count: 'int',
    last_updated_at: 'timestamptz',
    last_updated_snapshot_id: 'long',
  },
  position_deletes: {
    file_path: 'string',
    pos: 'long',
    delete_file_path: 'string',
    partition: 'json',
    spec_id: 'int',
    content_offset: 'long',
    content_size_in_bytes: 'long',
  },
  properties: {
    key: 'string',
    value: 'string',
  },
};

export type IcebergMetadataTable = keyof typeof schemas;

export function isWholeHistoryMetadataTable(
  name: IcebergMetadataTable,
): boolean {
  return name.startsWith('all_') ||
    ['snapshots', 'history', 'refs', 'metadata_log_entries'].includes(name);
}

export function isMetadataTable(name: string): name is IcebergMetadataTable {
  return Object.hasOwn(schemas, name);
}

function jsonValue(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return String(value);
  }
  if (value instanceof Uint8Array) {
    return bytesToHex(value);
  }
  if (value instanceof Map) {
    const entries: [string, unknown][] = [];
    value.forEach((item: unknown, key: unknown) => {
      entries.push([String(key), jsonValue(item)]);
    });
    return Object.fromEntries(entries);
  }
  if (Array.isArray(value)) {
    return value.map(jsonValue);
  }
  if (value !== null && typeof value === 'object') {
    const entries: [string, unknown][] = [];
    for (const key of Object.keys(value)) {
      entries.push([key, jsonValue(Reflect.get(value, key))]);
    }
    return Object.fromEntries(entries);
  }
  return value;
}

function jsonText(value: unknown): string | undefined {
  if (typeof value === 'number') {
    if (Object.is(value, -0)) {
      return '-0.0';
    }
    if (Number.isNaN(value)) {
      // JSON has no non-finite numeric literals, so preserve their names.
      return '"NaN"';
    }
    if (value === Infinity) {
      return '"Infinity"';
    }
    if (value === -Infinity) {
      return '"-Infinity"';
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    return '[' + items.map((item) => jsonText(item) ?? 'null').join(',') + ']';
  }
  if (value !== null && typeof value === 'object') {
    const entries: string[] = [];
    for (const key of Object.keys(value)) {
      const item = jsonText(Reflect.get(value, key));
      if (item !== undefined) {
        entries.push(`${JSON.stringify(key)}:${item}`);
      }
    }
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

function json(value: unknown): string {
  return jsonText(jsonValue(value)) ?? 'null';
}

export function metadataScanTable(
  table: IcebergScanTable,
  name: IcebergMetadataTable,
  selection?: IcebergSnapshotSelection,
): IcebergScanTable | undefined {
  if (name === 'properties') {
    const properties = table.metadata?.properties ?? {};
    const entries = Object.entries(properties);
    return {
      schema: {
        fields: [
          { name: 'key', type: 'string' },
          { name: 'value', type: 'string' },
        ],
      },
      async *scanColumns({ columns, signal }) {
        const positions = columns.map((column) => column === 'key' ? 0 : 1);
        const values = entries.map(([key, value]) => [key, value]);
        for (
          let start = 0;
          start < values.length;
          start += icebergScanBatchSize
        ) {
          signal?.throwIfAborted();
          const rows = values.slice(start, start + icebergScanBatchSize);
          yield {
            rowCount: rows.length,
            columns: Object.fromEntries(columns.map((column, index) => {
              const position = requireValue(
                positions[index],
                'Missing metadata column position',
              );
              return [column, rows.map((row) => row[position])];
            })),
          };
        }
      },
    };
  }
  const scan = table.scanMetadata?.bind(table);
  if (!scan) {
    if (table.metadata) {
      throw new SqlError(
        'UNSUPPORTED_FEATURE',
        'This table does not expose metadata scans. ' +
          'Attach its catalog to query metadata tables.',
      );
    }
    return;
  }
  if (selection && isWholeHistoryMetadataTable(name)) {
    throw new SqlError(
      'INVALID_OPERATION',
      `Metadata table ${name} describes all retained snapshots`,
    );
  }
  const schema: Record<string, IcebergFieldType> = { ...schemas[name] };
  if (name === 'snapshots') {
    schema.summary = {
      type: 'map',
      key: 'string',
      value: 'string',
      'value-required': true,
    };
  }
  if (
    ['files', 'data_files', 'delete_files', 'all_files', 'all_data_files',
      'all_delete_files'].includes(name)
  ) {
    schema.partition = partitionStructType(table);
  }
  const fields = Object.entries(schema).map(([name, type]) => ({
    name,
    type: type === 'json' ? 'string' : type,
  }));
  return {
    schema: { fields },
    async *scanColumns({ columns, signal }) {
      const makeVectors = () =>
        columns.map((name) => ({
          name,
          values: new Array<unknown>(),
        }));
      let vectors = makeVectors();
      let rowCount = 0;
      const batch = () => ({
        rowCount,
        columns: Object.fromEntries(
          vectors.map(({ name, values }) => [name, values]),
        ),
      });
      for await (const entry of scan(name, { ...selection, signal })) {
        signal?.throwIfAborted();
        for (const { name, values } of vectors) {
          const value: unknown = Reflect.get(entry, name) ?? null;
          values.push(
            schema[name] === 'json' && value !== null ? json(value) : value,
          );
        }
        if (++rowCount < icebergScanBatchSize) {
          continue;
        }
        yield batch();
        rowCount = 0;
        vectors = makeVectors();
      }
      if (rowCount) {
        yield batch();
      }
    },
  };
}
