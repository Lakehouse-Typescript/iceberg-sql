import { SqlError } from '../shared/errors.ts';
import type {
  CreateNamespaceStatement,
  CreateTableStatement,
  CreateViewStatement,
  DropTableStatement,
  QName,
  ShowStatement,
  Statement,
} from '../parser/ast.ts';
import type { Relation } from '../query-plan/plan.ts';
import type { Column, RuntimeTableProvider } from '../table-source/source.ts';
import {
  isMetadataTable,
  type IcebergMetadataTable,
} from '../iceberg/scan/metadata-table-source.ts';
import {
  catalogError,
  tableDefinition,
} from '../iceberg/catalog/catalog.ts';
import { icebergWriteRows } from '../iceberg/write/writable-table-source.ts';
import {
  nameParts,
  registeredTableKey,
  resolvedTable,
  tableName,
  tableKey,
} from './table-references.ts';
import { identifierKey } from '../parser/identifiers.ts';
import { profiled } from '../runtime/profile.ts';
import { SessionPlanner } from './session-plan.ts';
import type { ExecuteOptions, DdlResult } from './session.ts';
import { resolveLimits } from '../runtime/limits.ts';
import type { ResolvedSqlLimits } from '../runtime/limits.ts';
import {
  createCatalogView,
  loadCatalogProvider,
} from './session-catalog-views.ts';
import type { TableLoads, ViewStack } from './session-catalog-views.ts';
import {
  isWriteTarget,
  rebaseName,
  resolveRegisteredBranchFallbacks,
  setBranchQualifier,
  setBranchQualifiers,
  setWriteBranch,
  statementTables,
} from './session-catalog-branches.ts';
import {
  catalogFor,
  tableIdentifier,
} from './session-catalog-bindings.ts';
import type {
  CatalogBindings,
} from './session-catalog-bindings.ts';
export type {
  CatalogBinding,
  CatalogBindings,
} from './session-catalog-bindings.ts';

export type TableRegistry = ReadonlyMap<string, RuntimeTableProvider>;
export async function resolveTables(
  tables: TableRegistry,
  catalogs: CatalogBindings,
  statement: Statement,
  signal?: AbortSignal,
  limits?: ResolvedSqlLimits,
): Promise<TableRegistry> {
  const effectiveLimits = limits ?? resolveLimits(undefined, false);
  return await resolveTablesInScope(
    tables,
    catalogs,
    statement,
    signal,
    effectiveLimits,
    new Map(),
    [],
  );
}

function catalogTableLoader(
  tables: TableRegistry,
  catalogs: CatalogBindings,
  signal: AbortSignal | undefined,
  limits: ResolvedSqlLimits,
  loading: TableLoads,
  viewStack: ViewStack,
  resolveInScope: typeof resolveTablesInScope,
): (parts: string[]) => Promise<RuntimeTableProvider> {
  return (parts) => {
    const { catalog, id, binding } = tableIdentifier(catalogs, [...parts]);
    return loadCatalogProvider(
      tables,
      catalogs,
      catalog,
      binding,
      id,
      signal,
      limits,
      loading,
      viewStack,
      resolveInScope,
    );
  };
}

async function resolveTablesInScope(
  tables: TableRegistry,
  catalogs: CatalogBindings,
  statement: Statement,
  signal: AbortSignal | undefined,
  limits: ResolvedSqlLimits,
  loading: TableLoads,
  viewStack: ViewStack,
): Promise<TableRegistry> {
  signal?.throwIfAborted();
  if (!catalogs.size) {
    return resolveRegisteredBranchFallbacks(tables, statement);
  }
  if (
    statement.type === 'show' ||
    statement.type === 'create-table' ||
    statement.type === 'create-view' ||
    statement.type === 'create-namespace'
  ) {
    return tables;
  }
  const references = statementTables(statement);
  if ('target' in statement) {
    references.set(tableKey(statement.target), statement.target);
  }
  if (!references.size) {
    return tables;
  }
  const scope = new Map(tables);
  const load = catalogTableLoader(
    tables,
    catalogs,
    signal,
    limits,
    loading,
    viewStack,
    resolveTablesInScope,
  );
  await Promise.all(
    [...references].map(async ([key, name]) => {
      if (resolvedTable(tables, name)) {
        delete name.branchFallback;
        return;
      }
      const metadata =
        name.schema !== undefined && isMetadataTable(name.name)
          ? name.name
          : undefined;
      const registeredMetadata = metadata && name.schema
        ? tables.get(registeredTableKey(name.schema))?.metadataTable?.(metadata)
        : undefined;
      const parts = nameParts(name);
      try {
        const provider = await load(parts);
        delete name.branchFallback;
        scope.set(key, provider);
      } catch (error) {
        if (await resolveBranchFallback(
          tables, statement, key, name, signal, load, scope, error,
        )) {
          return;
        }
        if (!metadata || !catalogError(error, 'missing', signal)) {
          throw error;
        }
        if (registeredMetadata) {
          scope.set(key, registeredMetadata);
          return;
        }
        scope.set(
          key,
          await metadataTableFallback(metadata, parts, load, error),
        );
      }
    }),
  );
  signal?.throwIfAborted();
  return scope;
}

async function resolveBranchFallback(
  tables: TableRegistry,
  statement: Statement,
  key: string,
  name: QName,
  signal: AbortSignal | undefined,
  load: (parts: string[]) => Promise<RuntimeTableProvider>,
  scope: Map<string, RuntimeTableProvider>,
  error: unknown,
): Promise<boolean> {
  const fallback = name.branchFallback;
  if (!fallback || !catalogError(error, 'missing', signal)) {
    return false;
  }
  if (fallback.hasSnapshot) {
    throw new SqlError(
      'SYNTAX_ERROR',
      'Use either a branch suffix or an explicit snapshot clause',
    );
  }
  let provider: RuntimeTableProvider;
  try {
    provider = resolvedTable(tables, fallback.target) ??
      await load(nameParts(fallback.target));
  } catch (fallbackError) {
    if (catalogError(fallbackError, 'missing', signal)) {
      throw error;
    }
    throw fallbackError;
  }
  if (isWriteTarget(statement, name)) {
    const branchProvider = provider.atSnapshot?.({ ref: fallback.branch });
    setBranchQualifiers(statement, key, fallback.target.name);
    rebaseName(name, fallback.target);
    setWriteBranch(statement, fallback.branch);
    if (branchProvider) {
      scope.set(key, branchProvider);
    }
    scope.set(tableKey(name), provider);
    return true;
  }
  const branchProvider = provider.atSnapshot?.({ ref: fallback.branch });
  if (!branchProvider) {
    throw new SqlError(
      'INVALID_OPERATION',
      `Branch selection requires an Iceberg table: ${tableName(name)}`,
    );
  }
  setBranchQualifier(name, fallback.target.name);
  setBranchQualifiers(statement, key, fallback.target.name);
  scope.set(key, branchProvider);
  return true;
}

async function metadataTableFallback(
  metadata: IcebergMetadataTable,
  parts: string[],
  load: (parts: string[]) => Promise<RuntimeTableProvider>,
  error: unknown,
): Promise<RuntimeTableProvider> {
  const parent = await load(parts.slice(0, -1));
  const provider = parent.metadataTable?.(metadata);
  if (!provider) {
    throw error;
  }
  return provider;
}

export function showCatalog(
  catalogs: CatalogBindings,
  { namespace: name, objects }: ShowStatement,
): Relation {
  const parts = name ? nameParts(name) : [];
  const explicitCatalog =
    parts.length === 1 && catalogs.has(identifierKey(parts[0] ?? ''));
  const { catalog, namespace } = catalogFor(catalogs, parts);
  const parent =
    objects === 'namespaces' && (!name || explicitCatalog) ? [] : namespace;
  const columns: Column[] =
    objects === 'tables'
      ? [
          { name: 'namespace', type: 'string' },
          { name: 'table_name', type: 'string' },
        ]
      : [{ name: 'namespace', type: 'string' }];
  return profiled({
    columns,
    plan: {
      operator: objects === 'tables' ? 'ShowTables' : 'ShowNamespaces',
    },
    async *rows(signal) {
      signal?.throwIfAborted();
      if (objects === 'tables') {
        for await (const table of await catalog.listTables(parent, {
          signal,
        })) {
          signal?.throwIfAborted();
          yield [table.namespace.join('.'), table.name];
        }
      } else {
        for await (const item of await catalog.listNamespaces(parent, {
          signal,
        })) {
          signal?.throwIfAborted();
          yield [item.join('.')];
        }
      }
    },
  });
}

async function createCatalogNamespace(
  catalogs: CatalogBindings,
  parts: string[],
  signal: AbortSignal | undefined,
): Promise<DdlResult> {
  const { catalog, namespace } = catalogFor(catalogs, parts);
  if (!catalog.createNamespace) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'The catalog does not support CREATE NAMESPACE',
    );
  }
  await catalog.createNamespace(namespace, { signal });
  return {
    kind: 'ddl',
    command: 'create-namespace',
    status: 'applied',
  };
}

export async function createCatalogObject(
  tables: TableRegistry,
  catalogs: CatalogBindings,
  statement:
    | CreateTableStatement
    | CreateViewStatement
    | CreateNamespaceStatement,
  options: ExecuteOptions,
  limits: ResolvedSqlLimits,
): Promise<DdlResult> {
  const parts = nameParts(statement.target);
  const { signal, parameters } = options;
  let command: Extract<DdlResult, { status: 'skipped' }>['command'] =
    statement.type;
  if (statement.type === 'create-table' && statement.source) {
    command = statement.orReplace
      ? 'create-or-replace-table-as'
      : 'create-table-as';
  }
  try {
    if (statement.type === 'create-namespace') {
      return await createCatalogNamespace(catalogs, parts, signal);
    }
    const { catalog, id } = tableIdentifier(catalogs, parts);
    if (statement.type === 'create-view') {
      return await createCatalogView(
        tables,
        catalogs,
        catalog,
        id,
        statement,
        options,
        limits,
        resolveTables,
      );
    }
    if (statement.source) {
      const createAs = statement.orReplace
        ? catalog.createOrReplaceTableAs
        : catalog.createTableAs;
      if (!createAs) {
        throw new SqlError(
          'UNSUPPORTED_FEATURE',
          statement.orReplace
            ? 'The catalog does not support atomic CREATE OR REPLACE ' +
              'TABLE AS SELECT'
            : 'The catalog does not support atomic CREATE TABLE AS SELECT',
        );
      }
      const resolved = await resolveTables(
        tables,
        catalogs,
        statement.source,
        signal,
        limits,
      );
      signal?.throwIfAborted();
      const query = new SessionPlanner(resolved, limits).plan(
        statement.source,
        parameters ?? [],
        new Map(),
      );
      const definition = tableDefinition(statement, query.columns);
      const input = icebergWriteRows(
        query.rows(signal),
        definition.schema.fields,
        signal,
        query.columns,
      );
      const { metadataLocation } = await createAs(
        id,
        definition,
        input,
        { signal },
      );
      return {
        kind: 'ddl',
        command: statement.orReplace
          ? 'create-or-replace-table-as'
          : 'create-table-as',
        status: 'applied',
        rowsWritten: input.count,
        metadataLocation,
      };
    }
    if (!catalog.createTable) {
      throw new SqlError(
        'UNSUPPORTED_FEATURE',
        'The catalog does not support CREATE TABLE',
      );
    }
    const { metadataLocation } = await catalog.createTable(
      id,
      tableDefinition(statement),
      { signal },
    );
    return {
      kind: 'ddl',
      command: 'create-table',
      status: 'applied',
      metadataLocation,
    };
  } catch (error) {
    if (!statement.ifNotExists || !catalogError(error, 'exists', signal)) {
      throw error;
    }
    return { kind: 'ddl', command, status: 'skipped' };
  }
}

export async function dropCatalogTable(
  catalogs: CatalogBindings,
  statement: DropTableStatement,
  options: ExecuteOptions,
): Promise<DdlResult> {
  const { catalog, id } = tableIdentifier(
    catalogs,
    nameParts(statement.target),
  );
  const drop = catalog.dropTable;
  if (!drop) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'The catalog does not support DROP TABLE',
    );
  }
  try {
    options.signal?.throwIfAborted();
    const dropped = await drop.call(catalog, id, {
      purge: statement.purge,
      signal: options.signal,
    });
    options.signal?.throwIfAborted();
    if (dropped === false) {
      if (statement.ifExists) {
        return {
          kind: 'ddl',
          command: 'drop-table',
          status: 'skipped',
        };
      }
      throw new SqlError(
        'CATALOG_NOT_FOUND',
        `No such table ${[...id.namespace, id.name].join('.')}`,
      );
    }
  } catch (error) {
    if (statement.ifExists && catalogError(error, 'missing', options.signal)) {
      return {
        kind: 'ddl',
        command: 'drop-table',
        status: 'skipped',
      };
    }
    throw error;
  }
  return {
    kind: 'ddl',
    command: 'drop-table',
    status: 'applied',
  };
}
