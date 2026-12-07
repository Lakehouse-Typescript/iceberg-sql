import type { QName } from '../parser/ast.ts';
import { SqlError } from '../shared/errors.ts';
import { exactLong } from '../iceberg/table-metadata.ts';
import type { CatalogBindings } from './session-catalog-bindings.ts';
import { tableIdentifier } from './session-catalog-bindings.ts';
import { nameParts } from './table-references.ts';

export interface RegisterTableResult {
  readonly kind: 'registration';
  readonly metadataLocation?: string | undefined;
  readonly current_snapshot_id: bigint | null;
  readonly total_records_count: bigint | null;
  readonly total_data_files_count: bigint | null;
}

function snapshotCount(value: string | undefined): bigint | null {
  return value && /^\d{1,19}$/u.test(value)
    ? exactLong(BigInt(value)) ?? null
    : null;
}

export async function registerCatalogTable(
  catalogs: CatalogBindings,
  target: QName,
  metadataLocation: string,
  signal?: AbortSignal,
): Promise<RegisterTableResult> {
  const { catalog, id } = tableIdentifier(catalogs, nameParts(target));
  if (!catalog.registerTable) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE', 'This Iceberg catalog does not register tables',
    );
  }
  signal?.throwIfAborted();
  const published = await catalog.registerTable(id, metadataLocation, {
    signal,
  });
  const currentId = exactLong(published.metadata?.['current-snapshot-id']);
  const snapshotId = currentId === -1n ? undefined : currentId;
  const snapshot = snapshotId === undefined ? undefined
    : published.metadata?.snapshots?.find(
      (entry) => exactLong(entry['snapshot-id']) === snapshotId,
    );
  return {
    kind: 'registration',
    metadataLocation: published.metadataLocation,
    current_snapshot_id: snapshotId ?? null,
    total_records_count: snapshotCount(snapshot?.summary?.['total-records']),
    total_data_files_count: snapshotCount(
      snapshot?.summary?.['total-data-files'],
    ),
  };
}
