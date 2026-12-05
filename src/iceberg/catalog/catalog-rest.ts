import { isWholeHistoryMetadataTable } from '../scan/metadata-table-source.ts';
import type {
  AppendDraft,
  PublishedTable,
  SqlCatalog,
  SqlCatalogTable,
  SqlOperationOptions,
  SqlTableDefinition,
  SqlTableIdentifier,
} from './catalog.ts';
import { SqlError } from '../../shared/errors.ts';
import type {
  IcebergScanOptions,
  ScanTelemetry,
} from '../../table-source/source.ts';
import { currentSchema } from '../table-metadata.ts';
import { hasSelection, publishedSelection } from './catalog-rest-selection.ts';
import { requireValue } from '../../shared/require-value.ts';
import {
  createOrReplaceTableAs,
  tableAs,
} from './catalog-rest-create-table.ts';
import type {
  IcebergRestCatalog,
  IcebergRestTable,
} from './catalog-rest-types.ts';
import { wrapWrites } from './catalog-rest-writes.ts';
import type { WrappedTable } from './catalog-rest-writes.ts';
export type { IcebergRestCatalog } from './catalog-rest-types.ts';

function restTableDefinition(
  definition: SqlTableDefinition,
): Omit<SqlTableDefinition, 'constraints'> {
  const { constraints, ...rest } = definition;
  if (constraints?.length) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'The Iceberg REST create-table request does not ' +
        'support table constraints',
    );
  }
  return rest;
}

function wrapRead(
  catalog: IcebergRestCatalog,
  id: SqlTableIdentifier,
  original: SqlCatalogTable,
  published: PublishedTable | undefined,
): SqlCatalogTable {
  let latest: SqlCatalogTable | undefined;
  const snapshotId = published?.metadata?.['current-snapshot-id'];
  const hasSnapshot = snapshotId !== undefined && snapshotId !== null &&
    snapshotId !== -1 && snapshotId !== -1n;
  const publishedEmpty = published?.metadata !== undefined &&
    (snapshotId === null || snapshotId === -1 || snapshotId === -1n);
  const read = async (signal?: AbortSignal): Promise<SqlCatalogTable> =>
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

async function wrapTable(
  catalog: IcebergRestCatalog,
  id: SqlTableIdentifier,
  original: IcebergRestTable,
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
  const after = (write: Promise<unknown>) =>
    wrapWriteResult(catalog, id, original, write);
  return {
    ...wrapRead(catalog, id, original, published),
    ...wrapWrites(
      catalog,
      id,
      original,
      () =>
        (published?.metadata ?? original.metadata)?.['default-spec-id'] ?? 0,
      after,
    ),
  };
}

async function wrapWriteResult(
  catalog: IcebergRestCatalog,
  id: SqlTableIdentifier,
  original: IcebergRestTable,
  write: Promise<unknown>,
): Promise<WrappedTable> {
  const result = await write;
  if (result === null || typeof result !== 'object') {
    throw new SqlError(
      'INVALID_RESPONSE',
      'REST write did not return table metadata',
    );
  }
  if (isIcebergRestTable(result)) {
    return wrapTable(catalog, id, result);
  }
  return wrapTable(catalog, id, original, result);
}

function isIcebergRestTable(value: object): value is IcebergRestTable {
  return 'scanColumns' in value && typeof value.scanColumns === 'function' &&
    'schema' in value && value.schema !== null &&
    typeof value.schema === 'object';
}

export function icebergRestCatalog(
  catalog: IcebergRestCatalog,
): SqlCatalog {
  const createTable = catalog.createTable;
  const { createTableAs, createOrReplaceAs } = tableAsAdapters(catalog);
  const dropTable = catalog.dropTable?.bind(catalog);
  const loadView = catalog.loadView?.bind(catalog);
  const createView = catalog.createView?.bind(catalog);
  const iterateNamespaces = catalog.iterateNamespaces?.bind(catalog);
  const iterateTables = catalog.iterateTables?.bind(catalog);
  return {
    listNamespaces: (parent, options) =>
      iterateNamespaces
        ? iterateNamespaces(parent, options)
        : catalog.listNamespaces(parent, options),
    ...(iterateNamespaces && {
      iterateNamespaces: (parent, options) =>
        iterateNamespaces(parent, options),
    }),
    listTables: (name, options) =>
      iterateTables
        ? iterateTables(name, options)
        : catalog.listTables(name, options),
    ...(iterateTables && {
      iterateTables: (name, options) => iterateTables(name, options),
    }),
    ...(dropTable && {
      async dropTable(id, options) {
        options?.signal?.throwIfAborted();
        const dropped = await dropTable(id, options);
        options?.signal?.throwIfAborted();
        return dropped;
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
    ...(createTable && {
      async createTable(id, definition, options) {
        options?.signal?.throwIfAborted();
        const create = requireValue(
          createTable,
          'Missing REST table creation',
        );
        const { schema, ...settings } = restTableDefinition(definition);
        const table = await create.call(catalog, id, schema, {
          ...settings,
          signal: options?.signal,
        });
        options?.signal?.throwIfAborted();
        return table;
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

function tableAsAdapters(catalog: IcebergRestCatalog) {
  const createTableAsMethod = catalog.createTableAs;
  const createTableAsOperation = createTableAsMethod && (
    async (
      id: SqlTableIdentifier,
      definition: SqlTableDefinition,
      rows: Parameters<NonNullable<SqlCatalog['createTableAs']>>[2],
      options?: SqlOperationOptions,
    ) =>
      createTableAsMethod.call(
        catalog,
        id,
        restTableDefinition(definition),
        rows,
        options,
      )
  );
  const createTransaction = catalog.createTransaction;
  const createTableTransaction = createTransaction && (
    async (
      id: SqlTableIdentifier,
      definition: SqlTableDefinition,
      work: (transaction: AppendDraft) => Promise<void>,
      options?: SqlOperationOptions,
    ) =>
      createTransaction.call(
        catalog,
        id,
        restTableDefinition(definition),
        work,
        options,
      )
  );
  const createOrReplaceTransactionMethod = catalog.createOrReplaceTransaction;
  const createOrReplaceTransaction = createOrReplaceTransactionMethod && (
    async (
      id: SqlTableIdentifier,
      definition: SqlTableDefinition,
      work: (transaction: AppendDraft) => Promise<void>,
      options?: SqlOperationOptions,
    ) =>
      createOrReplaceTransactionMethod.call(
        catalog,
        id,
        restTableDefinition(definition),
        work,
        options,
      )
  );
  const createOrReplaceTableAsMethod = catalog.createOrReplaceTableAs;
  const createOrReplaceTableAsOperation = createOrReplaceTableAsMethod && (
    async (
      id: SqlTableIdentifier,
      definition: SqlTableDefinition,
      rows: Parameters<NonNullable<SqlCatalog['createOrReplaceTableAs']>>[2],
      options?: SqlOperationOptions,
    ) =>
      createOrReplaceTableAsMethod.call(
        catalog,
        id,
        restTableDefinition(definition),
        rows,
        options,
      )
  );
  const createTableAs = tableAs({
    ...(createTableAsOperation && {
      createTableAs: createTableAsOperation,
    }),
    ...(createTableTransaction && {
      createTransaction: createTableTransaction,
    }),
  });
  const createOrReplaceAs = createOrReplaceTableAs({
    ...(createOrReplaceTableAsOperation && {
      createOrReplaceTableAs: createOrReplaceTableAsOperation,
    }),
    ...(createOrReplaceTransaction && { createOrReplaceTransaction }),
  });
  return {
    createTableAs,
    createOrReplaceAs,
  };
}
