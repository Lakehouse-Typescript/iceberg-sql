import { SqlError } from '../shared/errors.ts';
import { minimumSigned64, signed64Limit } from '../values/constants.ts';
import type {
  IcebergField,
  IcebergScanTable,
  IcebergSnapshotSelection,
} from '../table-source/source.ts';
import type { SqlValue } from '../values/values.ts';

type Long = number | bigint;

export type IcebergConstraintMetadata = {
  readonly 'constraint-id': number;
  readonly name: string;
  readonly enforced: boolean;
  readonly 'timestamp-ms': Long;
} & (
  | {
      readonly type: 'check';
      readonly expression: boolean | Readonly<Record<string, unknown>>;
    }
  | {
      readonly type: 'unique' | 'primary-key';
      readonly 'field-ids': readonly number[];
    }
);

export interface IcebergSchema {
  readonly 'schema-id'?: number;
  readonly fields: readonly IcebergField[];
}

export type IcebergPartitionField = (
  | { readonly 'source-id': number; readonly 'source-ids'?: never }
  | { readonly 'source-id'?: never; readonly 'source-ids': readonly number[] }
) & {
  readonly 'field-id'?: number;
  readonly name: string;
  readonly transform: string;
};

export interface IcebergSnapshotMetadata {
  readonly 'format-version'?: number;
  readonly properties?: Readonly<Record<string, string>>;
  readonly 'last-constraint-id'?: number;
  readonly constraints?: readonly IcebergConstraintMetadata[];
  readonly 'default-spec-id'?: number;
  readonly 'partition-specs'?: readonly {
    'spec-id': number;
    fields: readonly IcebergPartitionField[];
  }[];
  readonly 'partition-spec'?: readonly IcebergPartitionField[];
  readonly schema?: IcebergSchema;
  readonly schemas?: readonly IcebergSchema[];
  readonly 'current-schema-id'?: number;
  readonly 'current-snapshot-id'?: Long | null;
  readonly snapshots?: readonly {
    'snapshot-id': Long;
    'sequence-number'?: Long;
    'schema-id'?: number;
    summary?: Readonly<Record<string, string>>;
  }[];
  readonly statistics?: readonly {
    'snapshot-id'?: Long;
    'blob-metadata'?: readonly {
      type?: string;
      fields?: readonly number[];
      'snapshot-id'?: Long;
      'sequence-number'?: Long;
      properties?: Readonly<Record<string, string>>;
    }[];
  }[];
  readonly refs?: Readonly<
    Record<string, { type: 'branch' | 'tag'; 'snapshot-id': Long }>
  >;
  readonly 'snapshot-log'?: readonly {
    'snapshot-id': Long;
    'timestamp-ms': Long;
  }[];
}

export function currentSchema(
  metadata?: IcebergSnapshotMetadata,
): IcebergSchema | undefined {
  return (
    metadata?.schemas?.find(
      (schema) => schema['schema-id'] === metadata['current-schema-id'],
    ) ?? metadata?.schema
  );
}

export function exactLong(value: SqlValue | undefined): bigint | undefined {
  if (
    typeof value !== 'bigint' &&
    !(typeof value === 'number' && Number.isSafeInteger(value))
  ) {
    return;
  }
  const number = BigInt(value);
  if (number >= minimumSigned64 && number < signed64Limit) {
    return number;
  }
}

function storedReference(metadata: IcebergSnapshotMetadata, ref: string) {
  return metadata.refs && Object.hasOwn(metadata.refs, ref)
    ? metadata.refs[ref]
    : undefined;
}

function snapshotIdAt(
  metadata: IcebergSnapshotMetadata,
  time: Long,
): Long | undefined {
  let id: Long | undefined;
  let latest: Long | undefined;
  for (const entry of metadata['snapshot-log'] ?? []) {
    const timestamp = entry['timestamp-ms'];
    if (timestamp <= time && (latest === undefined || timestamp >= latest)) {
      latest = timestamp;
      id = entry['snapshot-id'];
    }
  }
  return id;
}

export function snapshotIdForSelection(
  metadata: IcebergSnapshotMetadata | undefined,
  selection: IcebergSnapshotSelection = {},
): bigint | undefined {
  if (!metadata) {
    return;
  }
  const { snapshotId, ref, asOf } = selection;
  if (
    Number(snapshotId !== undefined) +
      Number(ref !== undefined) +
      Number(asOf !== undefined) >
    1
  ) {
    return;
  }
  let id = metadata['current-snapshot-id'];
  if (snapshotId !== undefined) {
    id = snapshotId;
  } else if (ref !== undefined && ref !== 'main') {
    id = storedReference(metadata, ref)?.['snapshot-id'];
  } else if (asOf !== undefined) {
    id = snapshotIdAt(metadata, asOf instanceof Date ? asOf.getTime() : asOf);
  }
  if (id === null || id === undefined || id === -1 || id === -1n) {
    return;
  }
  const selected = exactLong(id);
  return selected !== undefined && selected >= 0n ? selected : undefined;
}

function statisticsNdv(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) {
    return;
  }
  const estimate = Number(value);
  return Number.isFinite(estimate) ? estimate : undefined;
}

export function puffinDistinctValues(
  metadata: IcebergSnapshotMetadata | undefined,
  fields: readonly IcebergField[],
  selection: IcebergSnapshotSelection = {},
): ReadonlyMap<number, number> {
  const snapshotId = snapshotIdForSelection(metadata, selection);
  if (snapshotId === undefined || !metadata?.statistics?.length) {
    return new Map();
  }
  const snapshot = metadata.snapshots?.find(
    (entry) => exactLong(entry['snapshot-id']) === snapshotId,
  );
  const sequenceNumber = snapshot?.['sequence-number'] === undefined
    ? undefined
    : exactLong(snapshot['sequence-number']);
  const fieldIds = new Set(
    fields.flatMap(({ id }) => id === undefined ? [] : [id]),
  );
  const estimates = new Map<number, number>();
  for (const file of metadata.statistics) {
    if (exactLong(file['snapshot-id']) !== snapshotId) {
      continue;
    }
    for (const blob of file['blob-metadata'] ?? []) {
      if (
        blob.type !== 'apache-datasketches-theta-v1' ||
        blob.fields?.length !== 1
      ) {
        continue;
      }
      const [fieldId] = blob.fields;
      if (fieldId === undefined || !fieldIds.has(fieldId)) {
        continue;
      }
      if (
        exactLong(blob['snapshot-id']) !== snapshotId ||
        (sequenceNumber !== undefined &&
          exactLong(blob['sequence-number']) !== sequenceNumber)
      ) {
        continue;
      }
      const ndv = statisticsNdv(blob.properties?.ndv);
      if (ndv !== undefined && !estimates.has(fieldId)) {
        estimates.set(fieldId, ndv);
      }
    }
  }
  return estimates;
}

export function snapshotRowEstimate(
  metadata?: IcebergSnapshotMetadata,
  selection: IcebergSnapshotSelection = {},
): number | undefined {
  if (!metadata) {
    return;
  }
  const { snapshotId, ref, asOf } = selection;
  if (
    Number(snapshotId !== undefined) +
      Number(ref !== undefined) +
      Number(asOf !== undefined) >
    1
  ) {
    return;
  }
  let id = metadata['current-snapshot-id'];
  if (snapshotId !== undefined) {
    id = snapshotId;
  } else if (ref !== undefined && ref !== 'main') {
    id = storedReference(metadata, ref)?.['snapshot-id'];
  } else if (asOf !== undefined) {
    id = snapshotIdAt(metadata, asOf instanceof Date ? asOf.getTime() : asOf);
  } else if (id === null || id === -1 || id === -1n) {
    return 0;
  }
  if (id == null) {
    return;
  }
  const key = exactLong(id);
  if (key === undefined) {
    return;
  }
  const snapshot = metadata.snapshots?.find(
    (entry) => exactLong(entry['snapshot-id']) === key,
  );
  const total = snapshot?.summary?.['total-records'];
  if (typeof total !== 'string' || !/^\d+$/.test(total)) {
    return;
  }
  const rows = Number(total);
  // This is the number of records in live data files before row deletes.
  if (Number.isSafeInteger(rows)) {
    return rows;
  }
}

export function partitionFields(
  metadata: IcebergSnapshotMetadata,
): readonly IcebergPartitionField[] {
  const current = metadata['default-spec-id'] ?? 0;
  return (
    metadata['partition-specs']?.find((spec) => spec['spec-id'] === current)
      ?.fields ??
    metadata['partition-spec'] ??
    []
  );
}

function selectedSchema(
  metadata: IcebergSnapshotMetadata,
  selection: IcebergSnapshotSelection,
): IcebergSchema | undefined {
  const { ref, snapshotId, asOf } = selection;
  if (ref === 'main') {
    return;
  }
  const reference =
    ref === undefined ? undefined : storedReference(metadata, ref);
  if (ref !== undefined && !reference) {
    throw new SqlError('SNAPSHOT_NOT_FOUND', `Unknown snapshot ref ${ref}`);
  }
  if (reference?.type === 'branch') {
    return;
  }
  let snapshot = snapshotId ?? reference?.['snapshot-id'];
  if (asOf !== undefined) {
    const time = asOf instanceof Date ? asOf.getTime() : asOf;
    snapshot = snapshotIdAt(metadata, time) ?? snapshot;
    if (snapshot === undefined) {
      throw new SqlError(
        'SNAPSHOT_NOT_FOUND',
        `No snapshot at or before ${time}`,
      );
    }
  }
  if (snapshot === undefined) {
    return;
  }
  const entry = metadata.snapshots?.find(
    ({ 'snapshot-id': id }) => BigInt(id) === BigInt(snapshot),
  );
  if (!entry) {
    throw new SqlError('SNAPSHOT_NOT_FOUND', `Unknown snapshot ${snapshot}`);
  }
  const schemaId = entry['schema-id'] ?? metadata['current-schema-id'];
  if (schemaId === undefined || schemaId === metadata['current-schema-id']) {
    return;
  }
  const historical =
    metadata.schemas?.find((schema) => schema['schema-id'] === schemaId) ??
    (schemaId === (metadata.schema?.['schema-id'] ?? 0)
      ? metadata.schema
      : undefined);
  if (!historical) {
    throw new SqlError(
      'INVALID_RESPONSE',
      `Missing Iceberg schema ${schemaId}`,
    );
  }
  return historical;
}

export function fieldsAtSnapshot(
  table: IcebergScanTable,
  fields: readonly IcebergField[],
  selection: IcebergSnapshotSelection,
  projected: boolean,
): readonly IcebergField[] {
  const metadata = table.metadata;
  if (!metadata || !metadata.snapshots) {
    return fields;
  }
  const schema = selectedSchema(metadata, selection);
  if (!schema) {
    return fields;
  }
  return projected
    ? rebindFields(fields, table.schema?.fields, schema.fields)
    : schema.fields;
}

export function rebindFields(
  fields: readonly IcebergField[],
  before: readonly IcebergField[] | undefined,
  after: readonly IcebergField[],
): IcebergField[] {
  const previousIds = new Map(before?.map(({ name, id }) => [name, id]));
  const byId = new Map(after.map((field) => [field.id, field]));
  const byName = new Map(after.map((field) => [field.name, field]));
  return fields.flatMap((field) => {
    const id = field.id ?? previousIds.get(field.name);
    const match = id === undefined ? byName.get(field.name) : byId.get(id);
    if (!match) {
      return [];
    }
    return [
      field.distinctValues === undefined
        ? match
        : { ...match, distinctValues: field.distinctValues },
    ];
  });
}
