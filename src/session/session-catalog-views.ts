import { SqlError } from '../shared/errors.ts';
import type { CreateViewStatement, Statement } from '../parser/ast.ts';
import { icebergColumn } from '../iceberg/scan/read-values.ts';
import { icebergSource } from '../iceberg/scan/table-source.ts';
import { isQuery } from '../query/subquery/subquery.ts';
import {
  catalogError,
  tableDefinition,
} from '../iceberg/catalog/catalog.ts';
import type {
  CatalogTable,
  CatalogView,
  SqlCatalog,
  SqlCatalogViewMetadata,
  SqlTableIdentifier,
} from '../iceberg/catalog/catalog.ts';
import {
  writableIcebergSource,
} from '../iceberg/write/writable-table-source.ts';
import type {
  IcebergMutationTable,
} from '../iceberg/write/row-mutations.ts';
import { identifierKey, sameIdentifier } from '../parser/identifiers.ts';
import { parseSql } from '../parser/parse.ts';
import { requireValue } from '../shared/require-value.ts';
import type { SqlRow } from '../values/values.ts';
import { SessionPlanner } from './session-plan.ts';
import type { DdlResult, ExecuteOptions } from './session.ts';
import type { ResolvedSqlLimits } from '../runtime/limits.ts';
import type {
  CatalogBinding,
  CatalogBindings,
  TableRegistry,
} from './session-catalogs.ts';
import type { TableProvider } from '../table-source/source.ts';

export type ViewStack = readonly {
  readonly catalog: SqlCatalog;
  readonly key: string;
}[];

export type TableLoads = Map<SqlCatalog, Map<string, Promise<TableProvider>>>;

type ResolveInScope = (
  tables: TableRegistry,
  catalogs: CatalogBindings,
  statement: Statement,
  signal: AbortSignal | undefined,
  limits: ResolvedSqlLimits,
  loading: TableLoads,
  viewStack: ViewStack,
) => Promise<TableRegistry>;

type ResolveTables = (
  tables: TableRegistry,
  catalogs: CatalogBindings,
  statement: Statement,
  signal?: AbortSignal,
  limits?: ResolvedSqlLimits,
) => Promise<TableRegistry>;

function writableCatalogTable(
  table: CatalogTable,
): table is CatalogTable & IcebergMutationTable {
  return 'append' in table && typeof table.append === 'function';
}

async function catalogViewIdentifierExists(
  catalog: SqlCatalog,
  id: SqlTableIdentifier,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    await catalog.loadTable(id, { signal });
    return true;
  } catch (error) {
    if (!catalogError(error, 'missing', signal)) {
      throw error;
    }
  }
  if (!catalog.loadView) {
    return false;
  }
  try {
    await catalog.loadView(id, { signal });
    return true;
  } catch (error) {
    if (!catalogError(error, 'missing', signal)) {
      throw error;
    }
    return false;
  }
}

function scopedViewCatalogs(
  catalogs: CatalogBindings,
  source: CatalogBinding,
  version: SqlCatalogViewMetadata['versions'][number],
): CatalogBindings {
  const declaredCatalog = version['default-catalog'];
  const declaredKey = declaredCatalog === undefined
    ? undefined
    : identifierKey(declaredCatalog);
  let selectedKey: string;
  let selected: CatalogBinding;
  if (declaredKey !== undefined) {
    const binding = catalogs.get(declaredKey);
    if (!binding) {
      throw new SqlError(
        'CATALOG_NOT_FOUND',
        `View default catalog is not attached: ${declaredCatalog}`,
      );
    }
    selectedKey = declaredKey;
    selected = binding;
  } else {
    [selectedKey, selected] = requireValue(
      [...catalogs].find(([, binding]) => binding.catalog === source.catalog),
      'View source catalog is not attached',
    );
  }
  const scoped = new Map<string, CatalogBinding>([
    [selectedKey, {
      ...selected,
      namespace: [...version['default-namespace']],
    }],
  ]);
  for (const [key, binding] of catalogs) {
    if (key !== selectedKey) {
      scoped.set(key, binding);
    }
  }
  return scoped;
}

async function viewSource(
  tables: TableRegistry,
  catalogs: CatalogBindings,
  sourceBinding: CatalogBinding,
  metadata: SqlCatalogViewMetadata,
  signal: AbortSignal | undefined,
  limits: ResolvedSqlLimits,
  loading: TableLoads,
  viewStack: ViewStack,
  resolveInScope: ResolveInScope,
): Promise<TableProvider> {
  const version = metadata.versions.find(
    (candidate) =>
      candidate['version-id'] === metadata['current-version-id'],
  );
  if (!version) {
    throw new SqlError(
      'INVALID_RESPONSE',
      `View has no current version ${metadata['current-version-id']}`,
    );
  }
  const schema = metadata.schemas.find(
    (candidate) => candidate['schema-id'] === version['schema-id'],
  );
  if (!schema) {
    throw new SqlError(
      'INVALID_RESPONSE',
      `View version ${version['version-id']} has no matching schema`,
    );
  }
  const representation = ['iceberg-sql', 'spark', 'trino'].map((dialect) =>
    version.representations.find(
      (candidate) =>
        candidate.type === 'sql' &&
        candidate.dialect?.toLowerCase() === dialect &&
        typeof candidate.sql === 'string',
    )
  ).find((candidate) => candidate !== undefined);
  if (!representation || typeof representation.sql !== 'string') {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      `View version ${version['version-id']} has no supported SQL ` +
        'representation',
    );
  }
  const parsed = parseSql(
    representation.sql,
    viewLimits(representation.dialect, limits),
  );
  if (!isQuery(parsed)) {
    throw new SqlError(
      'INVALID_RESPONSE',
      'The iceberg-sql view representation must contain a query',
    );
  }
  const viewTables = await resolveInScope(
    tables,
    scopedViewCatalogs(catalogs, sourceBinding, version),
    parsed,
    signal,
    limits,
    loading,
    viewStack,
  );
  const relation = new SessionPlanner(viewTables, limits).plan(
    parsed,
    [],
    new Map(),
  );
  const columns = schema.fields.map(icebergColumn);
  if (columns.length > relation.columns.length) {
    throw new SqlError(
      'INVALID_RESPONSE',
      `View schema has ${columns.length} columns but its SQL representation ` +
        `produces only ${relation.columns.length}`,
    );
  }
  if (
    new Set(columns.map(({ name }) => identifierKey(name))).size !==
      columns.length
  ) {
    throw new SqlError(
      'INVALID_RESPONSE',
      'View schema contains duplicate columns',
    );
  }
  return {
    columns,
    async *scan(request) {
      const projection = request.columns.map(({ name }) => {
        return columns.findIndex((column) =>
          sameIdentifier(column.name, name)
        );
      });
      const scanSignal = request.signal ?? signal;
      const batchSize = 1_024;
      let batch: SqlRow[] = [];
      const emit = (rows: SqlRow[]) => ({
        rowCount: rows.length,
        vectors: projection.map((column) => ({
          get(index: number) {
            const row = requireValue(rows[index], 'Missing view row');
            return requireValue(row[column], 'Missing view column value');
          },
        })),
      });
      for await (const row of relation.rows(scanSignal)) {
        scanSignal?.throwIfAborted();
        batch.push(row);
        if (batch.length === batchSize) {
          yield emit(batch);
          batch = [];
        }
      }
      if (batch.length) {
        yield emit(batch);
      }
    },
  };
}

function viewLimits(
  dialect: string | undefined,
  limits: ResolvedSqlLimits,
): ResolvedSqlLimits {
  return {
    ...limits,
    ...(dialect?.toLowerCase() === 'trino' && { dialect: 'trino' }),
  };
}

export async function loadCatalogProvider(
  tables: TableRegistry,
  catalogs: CatalogBindings,
  catalog: SqlCatalog,
  binding: CatalogBinding,
  id: SqlTableIdentifier,
  signal: AbortSignal | undefined,
  limits: ResolvedSqlLimits,
  loading: TableLoads,
  viewStack: ViewStack,
  resolveInScope: ResolveInScope,
): Promise<TableProvider> {
  const key = JSON.stringify(id);
  if (
    viewStack.some((frame) => frame.catalog === catalog && frame.key === key)
  ) {
    throw new SqlError(
      'INVALID_OPERATION',
      `Circular SQL view reference: ${id.namespace.join('.')}.${id.name}`,
    );
  }
  let catalogLoads = loading.get(catalog);
  if (!catalogLoads) {
    loading.set(catalog, (catalogLoads = new Map()));
  }
  const cached = catalogLoads.get(key);
  if (cached) {
    return await cached;
  }
  const pending = (async () => {
    let table: CatalogTable;
    try {
      table = await catalog.loadTable(id, { signal });
    } catch (error) {
      if (!catalogError(error, 'missing', signal) || !catalog.loadView) {
        throw error;
      }
      let view: CatalogView;
      try {
        view = await catalog.loadView(id, { signal });
      } catch (viewError) {
        if (catalogError(viewError, 'missing', signal)) {
          throw error;
        }
        throw viewError;
      }
      return await viewSource(
        tables,
        catalogs,
        binding,
        view.metadata,
        signal,
        limits,
        loading,
        [...viewStack, { catalog, key }],
        resolveInScope,
      );
    }
    return writableCatalogTable(table)
      ? writableIcebergSource(table)
      : icebergSource(table);
  })();
  catalogLoads.set(key, pending);
  try {
    return await pending;
  } catch (error) {
    catalogLoads.delete(key);
    throw error;
  }
}

export async function createCatalogView(
  tables: TableRegistry,
  catalogs: CatalogBindings,
  catalog: SqlCatalog,
  id: SqlTableIdentifier,
  statement: CreateViewStatement,
  options: ExecuteOptions,
  limits: ResolvedSqlLimits,
  resolve: ResolveTables,
): Promise<DdlResult> {
  const { signal } = options;
  if (!catalog.createView) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'The catalog does not support CREATE VIEW',
    );
  }
  if (
    statement.ifNotExists &&
    await catalogViewIdentifierExists(catalog, id, signal)
  ) {
    return { kind: 'ddl', command: 'create-view', status: 'skipped' };
  }
  const resolved = await resolve(
    tables,
    catalogs,
    statement.query,
    signal,
    limits,
  );
  signal?.throwIfAborted();
  const query = new SessionPlanner(resolved, limits).plan(
    statement.query,
    [],
    new Map(),
  );
  const schema = tableDefinition({
    type: 'create-table',
    target: statement.target,
    ifNotExists: false,
    columns: [],
  }, query.columns).schema;
  const defaultBinding = requireValue(
    catalogs.values().next().value,
    'Missing attached catalog binding',
  );
  let view: CatalogView;
  try {
    view = await catalog.createView(
      id,
      {
        schema,
        defaultNamespace: defaultBinding.namespace,
        defaultCatalog: defaultBinding.name,
        representations: [{
          type: 'sql',
          dialect: 'iceberg-sql',
          sql: statement.querySql,
        }],
      },
      { signal },
    );
  } catch (error) {
    if (statement.ifNotExists && catalogError(error, 'exists', signal)) {
      return { kind: 'ddl', command: 'create-view', status: 'skipped' };
    }
    throw error;
  }
  return {
    kind: 'ddl',
    command: 'create-view',
    status: 'applied',
    metadataLocation: view.metadataLocation,
  };
}
