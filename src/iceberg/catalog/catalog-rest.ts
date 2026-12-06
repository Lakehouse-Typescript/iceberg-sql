import { isWholeHistoryMetadataTable } from '../scan/metadata-table-source.ts';
import { runWithAbortSignal } from '../../shared/abortable.ts';
import { catalogListings } from './catalog-listing.ts';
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
  IcebergSnapshotSelection,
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
  const selectPublishedSnapshot = <T extends IcebergSnapshotSelection>(
    selection: T,
  ): T =>
    publishedSelection(selection, hasSnapshot ? snapshotId : undefined);
  const readsEmptySnapshot = (selection: IcebergSnapshotSelection) =>
    publishedEmpty && !hasSelection(selection);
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
      const selection = selectPublishedSnapshot(settings);
      if (readsEmptySnapshot(settings)) {
        return;
      }
      yield* (await read(settings.signal)).scanColumns(selection);
    },
    ...(original.countRows && {
      async countRows(settings) {
        const request = settings ?? {};
        const selection = selectPublishedSnapshot(request);
        if (readsEmptySnapshot(request)) {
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
        const selection = selectPublishedSnapshot(settings);
        if (readsEmptySnapshot(settings)) {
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
          !isWholeHistoryMetadataTable(name) && readsEmptySnapshot(selection)
        ) {
          return (async function* () {})();
        }
        return scan.call(
          catalog,
          id,
          name,
          isWholeHistoryMetadataTable(name)
            ? selection
            : selectPublishedSnapshot(selection),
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
  return {
    ...catalogListings(catalog),
    ...(dropTable && {
      dropTable(id, options) {
        return runWithAbortSignal(
          options?.signal,
          () => dropTable(id, options),
        );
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
      createTable(id, definition, options) {
        return runWithAbortSignal(options?.signal, () => {
          const create = requireValue(
            createTable,
            'Missing REST table creation',
          );
          const { schema, ...settings } = restTableDefinition(definition);
          return create.call(catalog, id, schema, {
            ...settings,
            signal: options?.signal,
          });
        });
      },
    }),
    ...(createTableAs && { createTableAs }),
    ...(createOrReplaceAs && { createOrReplaceTableAs: createOrReplaceAs }),
    ...(loadView && {
      loadView(id, options) {
        return runWithAbortSignal(
          options?.signal,
          () => loadView(id, options),
        );
      },
    }),
    ...(createView && {
      createView(id, definition, options) {
        return runWithAbortSignal(
          options?.signal,
          () => createView(id, definition, options),
        );
      },
    }),
    async loadTable(id, options) {
      return wrapTable(catalog, id, await catalog.loadTable(id, options));
    },
  };
}

function tableAsAdapterMethods(
  catalog: IcebergRestCatalog,
  direct: IcebergRestCatalog['createTableAs'],
  transaction: IcebergRestCatalog['createTransaction'],
) {
  return {
    ...(direct && {
      async createTableAs(
        id: SqlTableIdentifier,
        definition: SqlTableDefinition,
        rows: Parameters<NonNullable<SqlCatalog['createTableAs']>>[2],
        options?: SqlOperationOptions,
      ) {
        return direct.call(
          catalog,
          id,
          restTableDefinition(definition),
          rows,
          options,
        );
      },
    }),
    ...(transaction && {
      async createTransaction(
        id: SqlTableIdentifier,
        definition: SqlTableDefinition,
        work: (transaction: AppendDraft) => Promise<void>,
        options?: SqlOperationOptions,
      ) {
        return transaction.call(
          catalog,
          id,
          restTableDefinition(definition),
          work,
          options,
        );
      },
    }),
  };
}

function tableAsAdapters(catalog: IcebergRestCatalog) {
  const createMethods = tableAsAdapterMethods(
    catalog,
    catalog.createTableAs,
    catalog.createTransaction,
  );
  const replaceMethods = tableAsAdapterMethods(
    catalog,
    catalog.createOrReplaceTableAs,
    catalog.createOrReplaceTransaction,
  );
  const createTableAs = tableAs(createMethods);
  const createOrReplaceAs = createOrReplaceTableAs({
    ...(replaceMethods.createTableAs && {
      createOrReplaceTableAs: replaceMethods.createTableAs,
    }),
    ...(replaceMethods.createTransaction && {
      createOrReplaceTransaction: replaceMethods.createTransaction,
    }),
  });
  return {
    createTableAs,
    createOrReplaceAs,
  };
}
