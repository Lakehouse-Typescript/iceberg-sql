import { SqlError } from '../../shared/errors.ts';
import { isWholeHistoryMetadataTable } from '../scan/metadata-table-source.ts';
import { hasSelection, publishedSelection } from './catalog-rest-selection.ts';
import type {
  IcebergScanTable, IcebergSnapshotSelection,
} from '../../table-source/source.ts';
import type {
  PublishedTable, SqlCatalogTable, SqlOperationOptions, SqlTableIdentifier,
} from './catalog.ts';
import type { IcebergRestCatalog } from './catalog-rest-types.ts';

type RestMetadataScan = NonNullable<IcebergScanTable['scanMetadata']>;

async function* emptyMetadata(): AsyncGenerator<object, void, unknown> {}

export function restMetadataScan(
  catalog: IcebergRestCatalog,
  id: SqlTableIdentifier,
  original: SqlCatalogTable,
  published: PublishedTable | undefined,
): RestMetadataScan | undefined {
  if (!published && original.scanMetadata) {
    return original.scanMetadata.bind(original);
  }
  const scan = catalog.scanMetadata?.bind(catalog);
  if (!scan) {
    return;
  }
  const metadata = published?.metadata ?? original.metadata;
  const snapshotId = metadata?.['current-snapshot-id'];
  const empty = snapshotId === null || snapshotId === -1 || snapshotId === -1n;
  const snapshot = empty ? undefined : snapshotId;
  const location = published
    ? published.metadataLocation
    : original.metadataLocation;
  return (name, selection = {}) => {
    const wholeHistory = isWholeHistoryMetadataTable(name);
    if (!wholeHistory && empty && !hasSelection(selection)) {
      return emptyMetadata();
    }
    const options = wholeHistory
      ? selection
      : publishedSelection(selection, snapshot);
    if (!wholeHistory || !location) {
      return scan(id, name, options);
    }
    return checkedMetadataScan(catalog, scan, id, name, options, location);
  };
}

async function* checkedMetadataScan(
  catalog: IcebergRestCatalog,
  scan: NonNullable<IcebergRestCatalog['scanMetadata']>,
  id: SqlTableIdentifier,
  name: Parameters<RestMetadataScan>[0],
  options: IcebergSnapshotSelection & SqlOperationOptions,
  location: string,
): AsyncGenerator<object, void, unknown> {
  const checkLocation = async () => {
    const table = await catalog.loadTable(id, { signal: options.signal });
    if (table.metadataLocation !== location) {
      throw new SqlError(
        'INVALID_OPERATION',
        'Table metadata changed during the scan. Reload the table and retry.',
      );
    }
  };
  await checkLocation();
  yield* scan(id, name, options);
  await checkLocation();
}
