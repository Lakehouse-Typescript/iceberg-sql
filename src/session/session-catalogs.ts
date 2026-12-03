import { SqlError } from '../shared/errors.ts';
import type {
  CreateNamespaceStatement,
  CreateTableStatement,
  CreateViewStatement,
  QName,
  ShowStatement,
  Statement,
} from '../parser/ast.ts';
import type { Relation } from '../query-plan/plan.ts';
import type { Column, TableProvider } from '../table-source/source.ts';
import { isQuery } from '../query/subquery/subquery.ts';
import { isMetadataTable } from '../iceberg/scan/metadata-table-source.ts';
import {
  catalogError,
  tableDefinition,
} from '../iceberg/catalog/catalog.ts';
import type {
  SqlCatalog,
  SqlTableIdentifier,
} from '../iceberg/catalog/catalog.ts';
import { icebergWriteRows } from '../iceberg/write/writable-table-source.ts';
import {
  nameParts,
  registeredTableKey,
  resolvedTable,
  tableKey,
  tableReferences,
} from './table-references.ts';
import { identifierKey } from '../parser/identifiers.ts';
import { profiled } from '../runtime/profile.ts';
import { requireValue } from '../shared/require-value.ts';
import { SessionPlanner } from './session-plan.ts';
import type { ExecuteOptions, DdlResult } from './session.ts';
import { resolveLimits } from '../runtime/limits.ts';
import type { ResolvedSqlLimits } from '../runtime/limits.ts';
import {
  createCatalogView,
  loadCatalogProvider,
} from './session-catalog-views.ts';
import type { TableLoads, ViewStack } from './session-catalog-views.ts';

export interface CatalogBinding {
  readonly catalog: SqlCatalog;
  readonly namespace: readonly string[];
  readonly name: string;
}

export type CatalogBindings = ReadonlyMap<string, CatalogBinding>;
export type TableRegistry = ReadonlyMap<string, TableProvider>;

function statementTables(statement: Statement): Map<string, QName> {
  if (statement.type === 'explain-analyze') {
    return tableReferences(statement.query);
  }
  if (statement.type === 'insert') {
    return tableReferences(statement.source);
  }
  if (statement.type === 'merge') {
    return tableReferences({
      type: 'select',
      columns: [],
      from: [statement.source],
    });
  }
  if (statement.type === 'delete' && statement.where) {
    return tableReferences({
      type: 'select',
      columns: [],
      where: statement.where,
    });
  }
  return isQuery(statement) ? tableReferences(statement) : new Map();
}

function catalogFor(
  catalogs: CatalogBindings,
  parts: string[],
): CatalogBinding {
  const [candidate] = parts;
  const explicit =
    candidate === undefined
      ? undefined
      : catalogs.get(identifierKey(candidate));
  const binding = explicit || catalogs.values().next().value;
  if (!binding) {
    throw new SqlError(
      'INVALID_OPERATION',
      'Attach an Iceberg catalog before using catalog SQL',
    );
  }
  if (explicit) {
    parts.shift();
  }
  return {
    catalog: binding.catalog,
    namespace: parts.length ? parts : binding.namespace,
    name: binding.name,
  };
}
function tableIdentifier(
  catalogs: CatalogBindings,
  parts: string[],
): {
  catalog: SqlCatalog;
  id: SqlTableIdentifier;
  binding: CatalogBinding;
} {
  const name = requireValue(parts.pop(), 'Expected a table identifier');
  const binding = catalogFor(catalogs, parts);
  return {
    catalog: binding.catalog,
    id: { namespace: binding.namespace, name },
    binding,
  };
}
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
  if (
    !catalogs.size ||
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
  const load = (parts: string[]): Promise<TableProvider> => {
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
      resolveTablesInScope,
    );
  };
  await Promise.all(
    [...references].map(async ([key, name]) => {
      if (resolvedTable(tables, name)) {
        return;
      }
      const metadata =
        name.schema !== undefined && isMetadataTable(name.name)
          ? name.name
          : undefined;
      if (
        metadata &&
        name.schema &&
        tables.get(registeredTableKey(name.schema))?.metadataTable?.(metadata)
      ) {
        return;
      }
      const parts = nameParts(name);
      try {
        scope.set(key, await load(parts));
      } catch (error) {
        if (!metadata || !catalogError(error, 'missing', signal)) {
          throw error;
        }
        const parent = await load(parts.slice(0, -1));
        const provider = parent.metadataTable?.(metadata);
        if (!provider) {
          throw error;
        }
        scope.set(key, provider);
      }
    }),
  );
  signal?.throwIfAborted();
  return scope;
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
