import type {
  AppendDraft, CatalogTable, CreateNamespace, Listing, PublishedTable,
  SqlCatalog, SqlOperationOptions, SqlReplacePartitionsOptions,
  SqlWriteOptions, SqlTableDefinition, SqlTableIdentifier,
} from './catalog.ts';
import type { IcebergRow } from '../write/writable-table-source.ts';
import type {
  NativeMergeOptions,
  NativePositionDelete,
  NativeRow,
  NativeUpdate,
} from '../write/row-mutations.ts';
import { isWholeHistoryMetadataTable } from '../scan/metadata-table-source.ts';
import type { IcebergMetadataTable } from '../scan/metadata-table-source.ts';
import type { IcebergPredicate } from '../../table-source/scan-predicate.ts';
import type {
  IcebergChange,
  IcebergRangeScanOptions,
  IcebergScanOptions,
  IcebergSnapshotSelection,
  ScanTelemetry,
} from '../../table-source/source.ts';
import { currentSchema } from '../table-metadata.ts';
import type { UpgradeableIcebergFormatVersion } from '../format-version.ts';
import type { IcebergPartitionField } from '../table-metadata.ts';
import { hasSelection, publishedSelection } from './catalog-rest-selection.ts';
import type {
  CompactOptions,
  ExpireOptions,
  RemoveOrphanFilesOptions,
  RewriteOptions,
  SchemaEdit,
} from '../write/table-command.ts';
import type { SqlConstraintEdit } from './catalog-v4.ts';
import { requireValue } from '../../shared/require-value.ts';
import {
  createOrReplaceTableAs,
  tableAs,
} from './catalog-rest-create-table.ts';

type MetadataOptions = IcebergSnapshotSelection & SqlOperationOptions;

export interface IcebergRestCatalog
  extends Omit<
    SqlCatalog,
    'listNamespaces' | 'listTables' | 'createNamespace'
  > {
  readonly supportsUnmatchedNullMergeKeys?: boolean | undefined;
  listNamespaces(
    parent: readonly string[],
    pageSize?: number,
    options?: SqlOperationOptions,
  ): Listing<readonly string[]>;
  listTables(
    namespace: readonly string[],
    options?: SqlOperationOptions,
  ): Listing<SqlTableIdentifier>;
  createNamespace?: CreateNamespace;
  createTransaction?(
    id: SqlTableIdentifier,
    definition: SqlTableDefinition,
    work: (transaction: AppendDraft) => Promise<void>,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  createOrReplaceTransaction?(
    id: SqlTableIdentifier,
    definition: SqlTableDefinition,
    work: (transaction: AppendDraft) => Promise<void>,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  scanMetadata?(
    id: SqlTableIdentifier,
    name: IcebergMetadataTable,
    options?: MetadataOptions,
  ): AsyncIterable<object, unknown, unknown>;
  scanAppends?(
    id: SqlTableIdentifier,
    options: IcebergRangeScanOptions,
  ): AsyncIterable<Readonly<Record<string, unknown>>, unknown, unknown>;
  scanChanges?(
    id: SqlTableIdentifier,
    options: IcebergRangeScanOptions,
  ): AsyncIterable<IcebergChange, unknown, unknown>;
  append?(
    id: SqlTableIdentifier,
    rows: AsyncIterable<IcebergRow, unknown, unknown>,
    options?: SqlWriteOptions,
  ): Promise<PublishedTable>;
  replacePartitions?(
    id: SqlTableIdentifier,
    rows: AsyncIterable<IcebergRow, unknown, unknown>,
    options?: SqlReplacePartitionsOptions,
  ): Promise<PublishedTable>;
  deleteWhere?(
    id: SqlTableIdentifier,
    where: IcebergPredicate,
    options?: SqlWriteOptions,
  ): Promise<PublishedTable>;
  deletePositions?(
    id: SqlTableIdentifier,
    positions: Iterable<NativePositionDelete, unknown, unknown>,
    options?: SqlWriteOptions,
  ): Promise<PublishedTable>;
  updateWhere?(
    id: SqlTableIdentifier,
    where: IcebergPredicate,
    update: NativeUpdate,
    options?: SqlWriteOptions & { columnFiles?: boolean },
  ): Promise<PublishedTable>;
  mergeInto?(
    id: SqlTableIdentifier,
    rows: AsyncIterable<NativeRow, unknown, unknown>,
    options: NativeMergeOptions,
  ): Promise<PublishedTable>;
  updateSchema?(
    id: SqlTableIdentifier,
    edit: SchemaEdit,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  updateProperties?(
    id: SqlTableIdentifier,
    updates: Record<string, string>,
    removals?: readonly string[],
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  updateConstraints?(
    id: SqlTableIdentifier,
    edits: readonly SqlConstraintEdit[],
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  validateConstraints?(
    id: SqlTableIdentifier,
    options?: SqlOperationOptions & { names?: readonly string[] },
  ): Promise<PublishedTable>;
  upgrade?(
    id: SqlTableIdentifier,
    formatVersion: UpgradeableIcebergFormatVersion,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  updatePartitionSpec?(
    id: SqlTableIdentifier,
    fields: readonly IcebergPartitionField[],
    options?: SqlOperationOptions & { expectedSpecId?: number },
  ): Promise<PublishedTable>;
  createRef?(
    id: SqlTableIdentifier,
    name: string,
    snapshot: bigint,
    type: 'branch' | 'tag',
    ifNotExists: boolean,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  fastForwardBranch?(
    id: SqlTableIdentifier,
    from: string,
    to: string,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  rollback?(
    id: SqlTableIdentifier,
    snapshot: bigint,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  rollbackToTime?(
    id: SqlTableIdentifier,
    time: bigint,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  compact?(
    id: SqlTableIdentifier,
    options?: CompactOptions,
  ): Promise<PublishedTable>;
  rewriteManifests?(
    id: SqlTableIdentifier,
    options?: RewriteOptions,
  ): Promise<PublishedTable>;
  expireSnapshots?(
    id: SqlTableIdentifier,
    options?: ExpireOptions,
  ): Promise<PublishedTable>;
  removeOrphanFiles?(
    id: SqlTableIdentifier,
    options?: RemoveOrphanFilesOptions,
  ): Promise<PublishedTable>;
}

type OptionsNamespaceRestCatalog = Omit<
  IcebergRestCatalog,
  'listNamespaces'
> & {
  listNamespaces(parent: readonly string[], options?: SqlOperationOptions):
    Listing<readonly string[]>;
};
type IcebergRestCatalogLike =
  | IcebergRestCatalog
  | OptionsNamespaceRestCatalog;

const usesPageSizeNamespaceListing = (
  catalog: IcebergRestCatalogLike,
): catalog is IcebergRestCatalog =>
  Object.prototype.toString.call(catalog.listNamespaces) ===
    '[object AsyncGeneratorFunction]';

type WriteMethod =
  | 'append'
  | 'replacePartitions'
  | 'deleteWhere'
  | 'deletePositions'
  | 'updateWhere'
  | 'mergeInto'
  | 'updateSchema'
  | 'updateProperties'
  | 'updateConstraints'
  | 'validateConstraints'
  | 'upgrade'
  | 'updatePartitionSpec'
  | 'createRef'
  | 'fastForwardBranch'
  | 'rollback'
  | 'rollbackToTime'
  | 'compact'
  | 'rewriteManifests'
  | 'expireSnapshots'
  | 'removeOrphanFiles';

type CatalogWrite<Args extends unknown[]> = (
  id: SqlTableIdentifier,
  ...args: Args
) => Promise<PublishedTable>;

type TableArgs<Method> =
  Method extends CatalogWrite<infer Args> ? Args : never;

type WrappedTable = CatalogTable & {
  readonly supportsUnmatchedNullMergeKeys?: boolean | undefined;
} & {
  [Key in WriteMethod]?: (
    ...args: TableArgs<IcebergRestCatalog[Key]>
  ) => Promise<WrappedTable>;
};

function wrapRead(
  catalog: IcebergRestCatalogLike,
  id: SqlTableIdentifier,
  original: CatalogTable,
  published: PublishedTable | undefined,
): CatalogTable {
  let latest: CatalogTable | undefined;
  const snapshotId = published?.metadata?.['current-snapshot-id'];
  const hasSnapshot = snapshotId !== undefined && snapshotId !== null &&
    snapshotId !== -1 && snapshotId !== -1n;
  const publishedEmpty = published?.metadata !== undefined &&
    (snapshotId === null || snapshotId === -1 || snapshotId === -1n);
  const read = async (signal?: AbortSignal): Promise<CatalogTable> =>
    published
      ? (latest ??= await catalog.loadTable(id, { signal }))
      : original;
  return {
    schema: currentSchema(published?.metadata) ?? original.schema,
    metadata: published?.metadata ?? original.metadata,
    metadataLocation: published
      ? published.metadataLocation
      : original.metadataLocation,
    ...(original.exactColumnPredicates !== undefined && {
      exactColumnPredicates: original.exactColumnPredicates,
    }),
    async *scanColumns(settings) {
      const selection = publishedSelection(
        settings,
        hasSnapshot ? snapshotId : undefined,
      );
      if (publishedEmpty && !hasSelection(settings)) {
        return;
      }
      yield* (await read(settings.signal)).scanColumns(selection);
    },
    ...(original.countRows && {
      async countRows(settings) {
        const selection = publishedSelection(
          settings ?? {},
          hasSnapshot ? snapshotId : undefined,
        );
        if (publishedEmpty && !hasSelection(settings ?? {})) {
          return 0n;
        }
        const table = await read(settings?.signal);
        const count = requireValue(table.countRows, 'Missing REST row count');
        return count.call(table, selection);
      },
    }),
    ...(original.runLocalColumnPartitions && {
      async runLocalColumnPartitions<T>(
        settings: IcebergScanOptions,
        program: URL,
        input: unknown,
        observers?: ScanTelemetry,
      ): Promise<readonly T[] | undefined> {
        const selection = publishedSelection(
          settings,
          hasSnapshot ? snapshotId : undefined,
        );
        if (publishedEmpty && !hasSelection(settings)) {
          return [];
        }
        const table = await read(settings.signal);
        const run = requireValue(
          table.runLocalColumnPartitions,
          'Missing REST column partition runner',
        );
        return run.bind(table)<T>(selection, program, input, observers);
      },
    }),
    ...(catalog.scanMetadata && {
      scanMetadata(name, settings) {
        const scan = requireValue(
          catalog.scanMetadata,
          'Missing REST metadata reader',
        );
        const selection = settings ?? {};
        if (
          publishedEmpty &&
          !isWholeHistoryMetadataTable(name) &&
          !hasSelection(selection)
        ) {
          return (async function* () {})();
        }
        return scan.call(
          catalog,
          id,
          name,
          isWholeHistoryMetadataTable(name)
            ? selection
            : publishedSelection(
                selection,
                hasSnapshot ? snapshotId : undefined,
              ),
        );
      },
    }),
    ...(catalog.scanAppends && {
      scanAppends(settings) {
        const scan = requireValue(
          catalog.scanAppends,
          'Missing REST append reader',
        );
        return scan.call(catalog, id, settings);
      },
    }),
    ...(catalog.scanChanges && {
      scanChanges(settings) {
        const scan = requireValue(
          catalog.scanChanges,
          'Missing REST change reader',
        );
        return scan.call(catalog, id, settings);
      },
    }),
  };
}

function wrapWrites(
  catalog: IcebergRestCatalogLike,
  id: SqlTableIdentifier,
  currentPartitionSpecId: () => number,
  after: (write: Promise<PublishedTable>) => Promise<WrappedTable>,
) {
  function bind<Args extends unknown[]>(
    read: () => CatalogWrite<Args> | undefined,
  ) {
    if (!read()) {
      return;
    }
    return (...args: Args) => {
      const operation = requireValue(read(), 'Missing REST write method');
      return after(operation.call(catalog, id, ...args));
    };
  }
  const append = bind(() => catalog.append);
  const replacePartitions = bind(() => catalog.replacePartitions);
  const deleteWhere = bind(() => catalog.deleteWhere);
  const deletePositions = bind(() => catalog.deletePositions);
  const updateWhere = bind(() => catalog.updateWhere);
  const mergeInto = bind(() => catalog.mergeInto);
  const updateSchema = bind(() => catalog.updateSchema);
  const updateProperties = bind(() => catalog.updateProperties);
  const updateConstraints = bind(() => catalog.updateConstraints);
  const validateConstraints = bind(() => catalog.validateConstraints);
  const upgrade = bind(() => catalog.upgrade);
  const partition = bind(() => catalog.updatePartitionSpec);
  const createRef = bind(() => catalog.createRef);
  const fastForwardBranch = bind(() => catalog.fastForwardBranch);
  const rollback = bind(() => catalog.rollback);
  const rollbackToTime = bind(() => catalog.rollbackToTime);
  const compact = bind(() => catalog.compact);
  const rewriteManifests = bind(() => catalog.rewriteManifests);
  const expireSnapshots = bind(() => catalog.expireSnapshots);
  const removeOrphanFiles = bind(() => catalog.removeOrphanFiles);
  const mutationWrites = () => ({
    ...(append && { append }),
    ...(replacePartitions && { replacePartitions }),
    ...(deleteWhere && { deleteWhere }),
    ...(deletePositions && { deletePositions }),
    ...(updateWhere && { updateWhere }),
  });
  const schemaWrites = () => ({
    ...(updateSchema && { updateSchema }),
    ...(updateProperties && { updateProperties }),
    ...(updateConstraints && { updateConstraints }),
    ...(validateConstraints && { validateConstraints }),
    ...(upgrade && { upgrade }),
  });
  const referenceWrites = () => ({
    ...(createRef && { createRef }),
    ...(fastForwardBranch && { fastForwardBranch }),
    ...(rollback && { rollback }),
    ...(rollbackToTime && { rollbackToTime }),
    ...(compact && { compact }),
    ...(rewriteManifests && { rewriteManifests }),
    ...(expireSnapshots && { expireSnapshots }),
    ...(removeOrphanFiles && { removeOrphanFiles }),
  });
  return {
    supportsBranchWrites: Boolean(
      append || replacePartitions || deleteWhere || deletePositions ||
        updateWhere || mergeInto,
    ),
    ...mutationWrites(),
    ...(mergeInto && {
      mergeInto,
      supportsUnmatchedNullMergeKeys: catalog.supportsUnmatchedNullMergeKeys,
    }),
    ...schemaWrites(),
    ...(partition && {
      updatePartitionSpec(
        fields: readonly IcebergPartitionField[],
        settings?: SqlOperationOptions,
      ) {
        return partition(fields, {
          ...settings,
          expectedSpecId: currentPartitionSpecId(),
        });
      },
    }),
    ...referenceWrites(),
  };
}

async function wrapTable(
  catalog: IcebergRestCatalogLike,
  id: SqlTableIdentifier,
  original: CatalogTable,
  published?: PublishedTable,
): Promise<WrappedTable> {
  if (
    published &&
    (published.metadata?.['current-snapshot-id'] === undefined ||
      currentSchema(published.metadata) === undefined)
  ) {
    // A partial commit response cannot pin its schema and rows together.
    original = await catalog.loadTable(id);
    published = undefined;
  }
  return {
    ...wrapRead(catalog, id, original, published),
    ...wrapWrites(
      catalog,
      id,
      () =>
        (published?.metadata ?? original.metadata)?.['default-spec-id'] ?? 0,
      async (write) => wrapTable(catalog, id, original, await write),
    ),
  };
}

export function icebergRestCatalog(
  catalog: IcebergRestCatalogLike,
): SqlCatalog {
  const createTableAs = tableAs(catalog);
  const createOrReplaceAs = createOrReplaceTableAs(catalog);
  return {
    listNamespaces: (parent, options) =>
      usesPageSizeNamespaceListing(catalog)
        ? catalog.listNamespaces(parent, undefined, options)
        : catalog.listNamespaces(parent, options),
    listTables: (name, options) =>
      catalog.listTables(name, options),
    ...(catalog.createNamespace && {
      createNamespace(name, options) {
        const create = requireValue(
          catalog.createNamespace,
          'Missing REST namespace creation',
        );
        return create.call(catalog, name, undefined, options);
      },
    }),
    ...(catalog.createTable && {
      createTable(id, definition, options) {
        const create = requireValue(
          catalog.createTable,
          'Missing REST table creation',
        );
        return create.call(catalog, id, definition, options);
      },
    }),
    ...(createTableAs && { createTableAs }),
    ...(createOrReplaceAs && { createOrReplaceTableAs: createOrReplaceAs }),
    async loadTable(id, options) {
      return wrapTable(catalog, id, await catalog.loadTable(id, options));
    },
  };
}
