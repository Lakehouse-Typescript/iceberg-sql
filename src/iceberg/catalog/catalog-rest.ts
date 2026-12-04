import { isWholeHistoryMetadataTable } from '../scan/metadata-table-source.ts';
import type {
  CatalogTable,
  Listing,
  PublishedTable,
  SqlCatalog,
  SqlOperationOptions,
  SqlTableIdentifier,
} from './catalog.ts';
import type {
  IcebergScanOptions,
  ScanTelemetry,
} from '../../table-source/source.ts';
import { currentSchema } from '../table-metadata.ts';
import type { IcebergPartitionField } from '../table-metadata.ts';
import { hasSelection, publishedSelection } from './catalog-rest-selection.ts';
import { requireValue } from '../../shared/require-value.ts';
import {
  createOrReplaceTableAs,
  tableAs,
} from './catalog-rest-create-table.ts';
import type { IcebergRestCatalog } from './catalog-rest-types.ts';
export type { IcebergRestCatalog } from './catalog-rest-types.ts';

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

function usesOptionsNamespaceListing(
  _catalog: IcebergRestCatalogLike,
  namespaceListing: IcebergRestCatalogOptions['namespaceListing'],
): _catalog is OptionsNamespaceRestCatalog {
  return namespaceListing === 'operation-options';
}

export interface IcebergRestCatalogOptions {
  /** Selects the legacy `(parent, options)` listNamespaces signature. */
  readonly namespaceListing?: 'page-size' | 'operation-options';
}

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
  | 'removeRef'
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
  const removeRef = bind(() => catalog.removeRef);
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
    ...(removeRef && { removeRef }),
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
  { namespaceListing = 'page-size' }: IcebergRestCatalogOptions = {},
): SqlCatalog {
  const createTableAs = tableAs(catalog);
  const createOrReplaceAs = createOrReplaceTableAs(catalog);
  const dropTable = catalog.dropTable?.bind(catalog);
  const loadView = catalog.loadView?.bind(catalog);
  const createView = catalog.createView?.bind(catalog);
  return {
    listNamespaces: (parent, options) =>
      usesOptionsNamespaceListing(catalog, namespaceListing)
        ? catalog.listNamespaces(parent, options)
        : catalog.listNamespaces(parent, undefined, options),
    listTables: (name, options) =>
      catalog.listTables(name, options),
    ...(dropTable && {
      async dropTable(id, options) {
        options?.signal?.throwIfAborted();
        await dropTable(id, options?.purge ?? false, options);
        options?.signal?.throwIfAborted();
        return true;
      },
    }),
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
    ...(loadView && {
      async loadView(id, options) {
        options?.signal?.throwIfAborted();
        const view = await loadView(id, options);
        options?.signal?.throwIfAborted();
        return view;
      },
    }),
    ...(createView && {
      async createView(id, definition, options) {
        options?.signal?.throwIfAborted();
        const view = await createView(id, definition, options);
        options?.signal?.throwIfAborted();
        return view;
      },
    }),
    async loadTable(id, options) {
      return wrapTable(catalog, id, await catalog.loadTable(id, options));
    },
  };
}
