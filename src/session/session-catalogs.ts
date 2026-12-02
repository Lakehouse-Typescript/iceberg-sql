import { SqlError } from '../shared/errors.ts';
import type {
  CreateNamespaceStatement,
  CreateTableStatement,
  QName,
  ShowStatement,
  Statement,
} from '../parser/ast.ts';
import type { Relation } from '../query-plan/plan.ts';
import type { Column, TableProvider } from '../table-source/source.ts';
import { icebergSource } from '../iceberg/scan/table-source.ts';
import { isQuery } from '../query/subquery/subquery.ts';
import { isMetadataTable } from '../iceberg/scan/metadata-table-source.ts';
import { catalogError, tableDefinition } from '../iceberg/catalog/catalog.ts';
import type {
  SqlCatalog,
  SqlTableIdentifier,
  CatalogTable,
} from '../iceberg/catalog/catalog.ts';
import {
  icebergWriteRows,
  writableIcebergSource,
} from '../iceberg/write/writable-table-source.ts';
import type {
  IcebergMutationTable,
} from '../iceberg/write/row-mutations.ts';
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
import type { ResolvedSqlLimits } from '../runtime/limits.ts';

export interface CatalogBinding {
  readonly catalog: SqlCatalog;
  readonly namespace: readonly string[];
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
  return isQuery(statement) ? tableReferences(statement) : new Map();
}

function writableCatalogTable(
  table: CatalogTable,
): table is CatalogTable & IcebergMutationTable {
  return 'append' in table && typeof table.append === 'function';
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
  };
}
function tableIdentifier(
  catalogs: CatalogBindings,
  parts: string[],
): { catalog: SqlCatalog; id: SqlTableIdentifier } {
  const name = requireValue(parts.pop(), 'Expected a table identifier');
  const { catalog, namespace } = catalogFor(catalogs, parts);
  return { catalog, id: { namespace, name } };
}
export async function resolveTables(
  tables: TableRegistry,
  catalogs: CatalogBindings,
  statement: Statement,
  signal?: AbortSignal,
): Promise<TableRegistry> {
  signal?.throwIfAborted();
  if (
    !catalogs.size ||
    statement.type === 'show' ||
    statement.type === 'create-table' ||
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
  const loading = new Map<
    SqlCatalog,
    Map<string, Promise<TableProvider>>
  >();
  const load = (parts: string[]): Promise<TableProvider> => {
    const { catalog, id } = tableIdentifier(catalogs, [...parts]);
    let tables = loading.get(catalog);
    if (!tables) {
      loading.set(catalog, (tables = new Map()));
    }
    const key = JSON.stringify(id);
    const cached = tables.get(key);
    if (cached) {
      return cached;
    }
    const pending = catalog.loadTable(id, { signal }).then((table) => {
      return writableCatalogTable(table)
        ? writableIcebergSource(table)
        : icebergSource(table);
    });
    tables.set(key, pending);
    return pending;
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
export async function createCatalogObject(
  tables: TableRegistry,
  catalogs: CatalogBindings,
  statement: CreateTableStatement | CreateNamespaceStatement,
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
    const { catalog, id } = tableIdentifier(catalogs, parts);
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
