import { invalidArgument } from '../../shared/errors.ts';
import { isSupportedIcebergFormatVersion } from '../format-version.ts';
import type { IcebergFormatVersion } from '../format-version.ts';

const httpStatus = Object.freeze({
  notFound: 404,
  conflict: 409,
});
import type { SqlTableDefinition } from './catalog-definition.ts';
import type { IcebergRow } from '../write/writable-table-source.ts';
import type {
  IcebergField,
  IcebergScanTable,
} from '../../table-source/source.ts';
import type { IcebergPredicate } from '../../table-source/scan-predicate.ts';

export interface SqlTableIdentifier {
  readonly namespace: readonly string[];
  readonly name: string;
}

export interface SqlCatalogTable extends IcebergScanTable {
  readonly schema: NonNullable<IcebergScanTable['schema']>;
  readonly metadataLocation?: string | undefined;
}

/** @deprecated Use SqlCatalogTable. */
export type CatalogTable = SqlCatalogTable;

export interface SqlCatalogView {
  readonly metadata: SqlCatalogViewMetadata;
  readonly metadataLocation: string;
}

/** @deprecated Use SqlCatalogView. */
export type CatalogView = SqlCatalogView;

export interface SqlCatalogViewMetadata {
  readonly 'view-uuid': string;
  readonly 'format-version': 1;
  readonly location: string;
  readonly schemas: readonly {
    readonly type: 'struct';
    readonly 'schema-id': number;
    readonly fields: readonly IcebergField[];
  }[];
  readonly 'current-version-id': number;
  readonly versions: readonly {
    readonly 'version-id': number;
    readonly 'schema-id': number;
    readonly representations: readonly {
      readonly type: string;
      readonly dialect?: string | undefined;
      readonly sql?: string | undefined;
    }[];
    readonly 'default-catalog'?: string | undefined;
    readonly 'default-namespace': readonly string[];
  }[];
}

export interface SqlViewDefinition {
  readonly schema: SqlTableDefinition['schema'];
  readonly representations: readonly {
    readonly type: 'sql';
    readonly dialect: string;
    readonly sql: string;
  }[];
  readonly defaultNamespace?: readonly string[];
  readonly defaultCatalog?: string | null;
  readonly properties?: Record<string, string>;
  readonly location?: string;
}

export type Listing<T> =
  | Iterable<T, unknown, unknown>
  | AsyncIterable<T, unknown, unknown>
  | Promise<
      Iterable<T, unknown, unknown> | AsyncIterable<T, unknown, unknown>
    >;

export interface SqlOperationOptions {
  readonly signal?: AbortSignal | undefined;
}

export interface SqlDropTableOptions extends SqlOperationOptions {
  readonly purge?: boolean | undefined;
}

export interface SqlWriteOptions extends SqlOperationOptions {
  readonly branch?: string | undefined;
}

export interface SqlReplacePartitionsOptions extends SqlWriteOptions {
  readonly overwriteByRowFilter?: IcebergPredicate | true | undefined;
}

export interface SqlCatalog {
  listNamespaces(
    parent: readonly string[],
    options?: SqlOperationOptions,
  ): Listing<readonly string[]>;
  iterateNamespaces?(
    parent: readonly string[],
    options?: SqlOperationOptions,
  ): AsyncIterable<readonly string[], unknown, unknown>;
  listTables(
    namespace: readonly string[],
    options?: SqlOperationOptions,
  ): Listing<SqlTableIdentifier>;
  iterateTables?(
    namespace: readonly string[],
    options?: SqlOperationOptions,
  ): AsyncIterable<SqlTableIdentifier, unknown, unknown>;
  loadTable(
    id: SqlTableIdentifier,
    options?: SqlOperationOptions,
  ): Promise<SqlCatalogTable>;
  dropTable?(
    id: SqlTableIdentifier,
    options?: SqlDropTableOptions,
  ): boolean | Promise<boolean>;
  loadView?(
    id: SqlTableIdentifier,
    options?: SqlOperationOptions,
  ): Promise<SqlCatalogView>;
  createView?(
    id: SqlTableIdentifier,
    definition: SqlViewDefinition,
    options?: SqlOperationOptions,
  ): Promise<SqlCatalogView>;
  createNamespace?(
    namespace: readonly string[],
    options?: SqlOperationOptions,
  ): void | Promise<void>;
  createTable?(
    id: SqlTableIdentifier,
    definition: SqlTableDefinition,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  createTableAs?(
    id: SqlTableIdentifier,
    definition: SqlTableDefinition,
    rows: AsyncIterable<IcebergRow, unknown, unknown>,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  createOrReplaceTableAs?(
    id: SqlTableIdentifier,
    definition: SqlTableDefinition,
    rows: AsyncIterable<IcebergRow, unknown, unknown>,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
}

export type IcebergLocalTableDefinitionOptions =
  Omit<SqlTableDefinition, 'schema'> & {
    formatVersion?: IcebergFormatVersion | undefined;
  };
export type AppendDraft = {
  append(
    rows: AsyncIterable<IcebergRow, unknown, unknown>,
    options?: SqlOperationOptions,
  ): Promise<unknown>;
};

export type CreateNamespace = (
  namespace: readonly string[],
  properties?: Record<string, string>,
  options?: SqlOperationOptions,
) => void | Promise<void>;

export interface IcebergLocalCatalog
  extends Omit<
    SqlCatalog,
    'createTable' | 'createTableAs' | 'createNamespace' | 'dropTable'
  > {
  dropTable?(
    id: SqlTableIdentifier,
    options?: SqlDropTableOptions,
  ): boolean | Promise<boolean>;
  createNamespace?: CreateNamespace;
  createTable(
    id: SqlTableIdentifier,
    schema: SqlTableDefinition['schema'],
    options?: IcebergLocalTableDefinitionOptions & SqlOperationOptions,
  ): Promise<PublishedTable>;
  createTransaction?(
    id: SqlTableIdentifier,
    schema: SqlTableDefinition['schema'],
    work: (transaction: { table: AppendDraft }) => Promise<void>,
    definition?: IcebergLocalTableDefinitionOptions,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  createOrReplaceTransaction?(
    id: SqlTableIdentifier,
    schema: SqlTableDefinition['schema'],
    work: (transaction: { table: AppendDraft }) => Promise<void>,
    definition?: IcebergLocalTableDefinitionOptions,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
}

function localDefinition({
  properties,
  ...definition
}: Omit<SqlTableDefinition, 'schema'>): IcebergLocalTableDefinitionOptions {
  const raw = properties?.['format-version'];
  const formatVersion = raw === undefined ? undefined : Number(raw);
  if (
    formatVersion !== undefined &&
    !isSupportedIcebergFormatVersion(formatVersion)
  ) {
    throw invalidArgument(`Invalid Iceberg format version: ${raw}`);
  }
  const tableProperties =
    properties &&
    Object.fromEntries(
      Object.entries(properties).filter(([key]) => key !== 'format-version'),
    );
  return { ...definition, properties: tableProperties, formatVersion };
}

export function icebergLocalCatalog(
  catalog: IcebergLocalCatalog,
): SqlCatalog {
  const dropTable = catalog.dropTable?.bind(catalog);
  const createNamespace = catalog.createNamespace?.bind(catalog);
  const createTransaction = catalog.createTransaction?.bind(catalog);
  const createOrReplaceTransaction =
    catalog.createOrReplaceTransaction?.bind(catalog);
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
    listTables: (namespace, options) =>
      iterateTables
        ? iterateTables(namespace, options)
        : catalog.listTables(namespace, options),
    ...(iterateTables && {
      iterateTables: (namespace, options) => iterateTables(namespace, options),
    }),
    loadTable: (id, options) => catalog.loadTable(id, options),
    ...(dropTable && {
      async dropTable(id, options) {
        options?.signal?.throwIfAborted();
        const dropped = await dropTable(
          id,
          { purge: options?.purge ?? false, signal: options?.signal },
        );
        options?.signal?.throwIfAborted();
        return dropped;
      },
    }),
    ...(loadView && {
      async loadView(id: SqlTableIdentifier, options?: SqlOperationOptions) {
        options?.signal?.throwIfAborted();
        const view = await loadView(id, options);
        options?.signal?.throwIfAborted();
        return view;
      },
    }),
    ...(createView && {
      async createView(
        id: SqlTableIdentifier,
        definition: SqlViewDefinition,
        options?: SqlOperationOptions,
      ) {
        options?.signal?.throwIfAborted();
        const view = await createView(id, definition, options);
        options?.signal?.throwIfAborted();
        return view;
      },
    }),
    ...(createNamespace && {
      createNamespace: (
        namespace: readonly string[],
        options?: SqlOperationOptions,
      ) => createNamespace(namespace, undefined, options),
    }),
    createTable(id, { schema, ...definition }, options) {
      return catalog.createTable(id, schema, {
        ...localDefinition(definition),
        signal: options?.signal,
      });
    },
    ...(createTransaction && {
      createTableAs(
        id: SqlTableIdentifier,
        { schema, ...definition }: SqlTableDefinition,
        rows: AsyncIterable<IcebergRow, unknown, unknown>,
        options?: SqlOperationOptions,
      ) {
        return createTransaction(
          id,
          schema,
          async (tableTransaction) => {
            await tableTransaction.table.append(rows, options);
          },
          localDefinition(definition),
          options,
        );
      },
    }),
    ...(createOrReplaceTransaction && {
      createOrReplaceTableAs(
        id: SqlTableIdentifier,
        { schema, ...definition }: SqlTableDefinition,
        rows: AsyncIterable<IcebergRow, unknown, unknown>,
        options?: SqlOperationOptions,
      ) {
        return createOrReplaceTransaction(
          id,
          schema,
          async (tableTransaction) => {
            await tableTransaction.table.append(rows, options);
          },
          localDefinition(definition),
          options,
        );
      },
    }),
  };
}

export type PublishedTable = {
  metadataLocation?: string;
  metadata?: IcebergScanTable['metadata'];
};

export function catalogError(
  error: unknown,
  kind: 'exists' | 'missing',
  signal?: AbortSignal,
): boolean {
  if (
    !error || typeof error !== 'object' ||
    (signal?.aborted && Object.is(error, signal.reason))
  ) {
    return false;
  }
  const expected = kind === 'exists'
    ? 'CATALOG_ALREADY_EXISTS'
    : 'CATALOG_NOT_FOUND';
  try {
    const icebergCode = 'icebergCode' in error ? error.icebergCode : undefined;
    if (icebergCode != null) {
      return icebergCode === expected;
    }
    const code = 'code' in error ? error.code : undefined;
    if (code === expected) {
      return true;
    }
    const status = 'status' in error ? error.status : undefined;
    return kind === 'exists'
      ? code === undefined && status === httpStatus.conflict
      : status === httpStatus.notFound;
  } catch {
    return false;
  }
}

export {
  icebergType,
  partitionField,
  tableDefinition,
} from './catalog-definition.ts';
export {
  icebergConstraintInput,
  icebergDefaultValue,
} from './catalog-v4.ts';
export type {
  IcebergSqlColumnType,
  IcebergSqlField,
} from './catalog-definition.ts';
export type {
  SqlConstraintEdit,
  SqlConstraintInput,
} from './catalog-v4.ts';
export type { SqlTableDefinition } from './catalog-definition.ts';

export { icebergRestCatalog } from './catalog-rest.ts';
export type { IcebergRestCatalog } from './catalog-rest.ts';
