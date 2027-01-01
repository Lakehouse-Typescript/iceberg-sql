import {
  invalidArgument, SqlError, SqlWriteModeError,
} from '../shared/errors.ts';
import { parseSql } from '../parser/parse.ts';
import type {
  Statement,
  AlterTableStatement,
  CallStatement,
} from '../parser/ast.ts';
import type { PlanStep, Relation } from '../query-plan/plan.ts';
import type {
  IcebergColumn, RuntimeTableProvider, TableProvider,
} from '../table-source/source.ts';
import { isQuery } from '../query/subquery/subquery.ts';
import type {
  SqlCatalog, SqlOperationOptions,
} from '../iceberg/catalog/catalog.ts';
import {
  registeredTableKey, resolvedTable, tableName,
} from './table-references.ts';
import {
  hasDuplicateIdentifiers,
  identifierKey,
} from '../parser/identifiers.ts';
import { resolveProcedure } from '../iceberg/write/table-command.ts';
import { analyzePlan, analyzeRelation } from '../runtime/profile.ts';
import type { AnalyzedPlanStep } from '../runtime/profile.ts';
import type { SqlRow, SqlValue } from '../values/values.ts';
import {
  batchStream, collectRows, openResult, readScalar,
  releaseExecutionSignalOnCompletion,
} from './session-stream.ts';
import type {
  OpenedQueryStream, QueryBatchOptions, QueryBatchStream,
} from './session-stream.ts';
import type { CatalogBinding, TableRegistry } from './session-catalogs.ts';
import {
  resolveTables, showCatalog, createCatalogObject, dropCatalogTable,
} from './session-catalogs.ts';
import type { RegisterTableResult } from './session-register-table.ts';
import { SessionPlanner } from './session-plan.ts';
import { resolveLimits } from '../runtime/limits.ts';
import type {
  ResolvedSqlLimits, SqlLimitSnapshot, SqlSessionOptions,
} from '../runtime/limits.ts';
import { executionSignal } from '../runtime/working-memory.ts';
import { effectiveResultRowsLimit } from '../runtime/query-limits.ts';
import {
  disposeLinkedAbortSignal,
} from '../shared/linked-abort-signal.ts';

export interface ReadOptions extends SqlOperationOptions {
  readonly parameters?: SqlRow;
}

export interface QueryExecutionOptions extends ReadOptions {
  /** Per-call output ceiling. Exceeding it raises SqlLimitError. */
  readonly maxResultRows?: number | undefined;
}

export interface ExecuteOptions extends ReadOptions {
  readonly update?: { readonly columnFiles?: boolean };
}

/**
 * @deprecated Use `QueryExecutionOptions` for reads and `ExecuteOptions` for
 * `execute()`.
 */
export interface QueryOptions extends ExecuteOptions {}

export interface QueryResult {
  readonly columns: readonly IcebergColumn[];
  readonly rows: readonly SqlRow[];
}

export interface QueryPreviewOptions extends QueryExecutionOptions {
  /** Rows to keep. One additional row determines whether more are available. */
  readonly limit: number;
}

export interface QueryPreview extends QueryResult {
  /** True when the query produced a row beyond the requested preview. */
  readonly truncated: boolean;
}

export interface QueryStream {
  readonly columns: readonly IcebergColumn[];
  /** A single-pass cursor. Call stream() again to rerun the query. */
  readonly rows: AsyncGenerator<SqlRow, void, unknown>;
}

type DdlCommand =
  | 'create-namespace'
  | 'create-table'
  | 'create-view'
  | 'create-table-as'
  | 'create-or-replace-table-as'
  | 'drop-table'
  | 'alter-table';

export type DdlResult = {
  readonly kind: 'ddl';
  readonly metadataLocation?: string | undefined;
} & (
  | {
      readonly status: 'applied';
      readonly command: 'create-table-as' | 'create-or-replace-table-as';
      readonly rowsWritten: bigint;
    }
  | {
      readonly status: 'applied';
      readonly command: Exclude<
        DdlCommand,
        'create-table-as' | 'create-or-replace-table-as'
      >;
    }
  | { readonly status: 'skipped'; readonly command: DdlCommand }
);

export type ExecuteResult =
  | WriteResult
  | DdlResult
  | RegisterTableResult
  | {
      readonly kind: 'maintenance';
      readonly metadataLocation?: string | undefined;
      readonly orphanFileCleanup?: import(
        '../iceberg/write/table-command.ts'
      ).RemoveOrphanFilesResult | undefined;
    };

export type WriteResult =
  | {
      readonly kind: 'write';
      readonly operation: 'append';
      readonly rowsWritten: bigint;
      readonly snapshotId?: bigint | undefined;
      readonly metadataLocation?: string | undefined;
    }
  | {
      readonly kind: 'write';
      readonly operation: 'overwrite';
      readonly rowsWritten: bigint;
      readonly snapshotId?: bigint | undefined;
      readonly metadataLocation?: string | undefined;
    }
  | {
      readonly kind: 'write';
      readonly operation: 'delete' | 'update' | 'merge';
      readonly rowsAffected?: bigint | undefined;
      readonly snapshotId?: bigint | undefined;
      readonly metadataLocation?: string | undefined;
    };

export class SqlSession {
  readonly #tables = new Map<string, RuntimeTableProvider>();

  readonly #catalogs = new Map<string, CatalogBinding>();

  readonly #limits: ResolvedSqlLimits;
  readonly #restricted: boolean;

  constructor(options: SqlSessionOptions = {}) {
    const { access = 'full' } = options;
    if (access !== 'full' && access !== 'restricted') {
      throw invalidArgument('Unknown SQL session access mode');
    }
    this.#restricted = access === 'restricted';
    this.#limits = resolveLimits(options.limits, this.#restricted);
  }

  /** Immutable settings and effective ceilings for this session. */
  get limits(): SqlLimitSnapshot {
    return this.#limits.snapshot;
  }

  attachCatalog(
    name: string,
    catalog: SqlCatalog,
    namespace: readonly string[] = ['default'],
  ): this {
    if (this.#restricted) {
      throw new SqlError(
        'ACCESS_DENIED', 'Restricted sessions cannot attach catalogs',
      );
    }
    const key = identifierKey(name);
    if (!name || this.#catalogs.has(key)) {
      throw invalidArgument(
        `Catalog already attached or name is empty: ${name}`,
      );
    }
    this.#catalogs.set(key, {
      catalog,
      namespace: [...namespace],
      name: key,
    });
    return this;
  }

  register<Provider extends TableProvider>(
    name: string,
    table: Provider,
  ): this {
    const key = registeredTableKey(name);
    if (!name || this.#tables.has(key)) {
      throw invalidArgument(
        `Table already registered or name is empty: ${name}`,
      );
    }
    if (hasDuplicateIdentifiers(table.columns.map(({ name }) => name))) {
      throw invalidArgument(`Table ${name} contains duplicate column names`);
    }
    this.#tables.set(key, table);
    return this;
  }

  async explain(sql: string, options: ReadOptions = {}): Promise<PlanStep> {
    options.signal?.throwIfAborted();
    const statement = this.#readStatement(sql);
    const tables = await resolveTables(
      this.#tables,
      this.#catalogs,
      statement,
      options.signal,
      this.#limits,
    );
    options.signal?.throwIfAborted();
    return this.#queryPlan(tables, statement, options.parameters ?? []).plan;
  }

  async explainAnalyze(
    sql: string,
    options: QueryExecutionOptions = {},
  ): Promise<AnalyzedPlanStep> {
    options.signal?.throwIfAborted();
    const maxResultRows = effectiveResultRowsLimit(
      this.#limits.maxResultRows, options.maxResultRows,
    );
    const planningStarted = performance.now();
    const statement = this.#readStatement(sql);
    const query =
      statement.type === 'explain-analyze' ? statement.query : statement;
    if (!isQuery(query) && query.type !== 'show') {
      throw new SqlError(
        'INVALID_OPERATION',
        'EXPLAIN ANALYZE requires a read-only query',
      );
    }
    const tables = await resolveTables(
      this.#tables,
      this.#catalogs,
      query,
      options.signal,
      this.#limits,
    );
    options.signal?.throwIfAborted();
    const relation = this.#queryPlan(tables, query, options.parameters ?? []);
    const planningMs = performance.now() - planningStarted;
    const signal = executionSignal(options.signal, this.#limits);
    try {
      return await analyzePlan(
        relation,
        signal,
        planningMs,
        maxResultRows,
      );
    } finally {
      disposeLinkedAbortSignal(signal);
    }
  }

  async stream(
    sql: string,
    options: QueryExecutionOptions = {},
  ): Promise<QueryStream> {
    const stream = await this.#openStream(
      sql,
      options.parameters ?? [],
      options.signal,
      options.maxResultRows,
    );
    return {
      columns: stream.columns,
      rows: releaseExecutionSignalOnCompletion(
        stream.rows, options.signal, this.#limits,
      ),
    };
  }

  async streamBatches(
    sql: string,
    options: QueryBatchOptions = {},
  ): Promise<QueryBatchStream> {
    const stream = await this.#openStream(
      sql, options.parameters ?? [], options.signal, options.maxResultRows,
    );
    return batchStream(stream, options, this.#limits);
  }

  async #openStream(
    sql: string,
    parameters: SqlRow,
    signal?: AbortSignal,
    requestLimit?: number,
  ): Promise<OpenedQueryStream> {
    signal?.throwIfAborted();
    const resultLimit = effectiveResultRowsLimit(
      this.#limits.maxResultRows, requestLimit,
    );
    const planningStarted = performance.now();
    const statement = this.#readStatement(sql);
    const tables = await resolveTables(
      this.#tables,
      this.#catalogs,
      statement,
      signal,
      this.#limits,
    );
    signal?.throwIfAborted();
    const relation = this.#queryPlan(
      tables, statement, parameters, planningStarted,
      resultLimit,
    );
    return openResult(relation, resultLimit);
  }

  async query(
    sql: string,
    options: QueryExecutionOptions = {},
  ): Promise<QueryResult> {
    const { columns, rows } = await this.#collect(sql, options);
    return { columns, rows };
  }

  /** Read a bounded sample and check for one more row in the same execution. */
  async preview(
    sql: string,
    options: QueryPreviewOptions,
  ): Promise<QueryPreview> {
    const limit = options?.limit;
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw invalidArgument('Preview limit must be a nonnegative safe integer');
    }
    return this.#collect(sql, options, limit);
  }

  /** Return exactly one SQL value, preserving null and exact numeric types. */
  async scalar(
    sql: string,
    options: QueryExecutionOptions = {},
  ): Promise<SqlValue> {
    return readScalar(await this.stream(sql, options));
  }

  async #collect(
    sql: string,
    options: QueryExecutionOptions,
    previewLimit?: number,
  ): Promise<QueryPreview> {
    const signal = executionSignal(options.signal, this.#limits);
    try {
      const opened = await this.#openStream(
        sql, options.parameters ?? [], signal, options.maxResultRows,
      );
      return await collectRows(
        opened, signal, this.#limits.maxCollectedRows, previewLimit,
      );
    } finally {
      disposeLinkedAbortSignal(signal);
    }
  }

  async execute(
    sql: string,
    options: ExecuteOptions = {},
  ): Promise<ExecuteResult> {
    options.signal?.throwIfAborted();
    if (this.#restricted) {
      throw new SqlError(
        'ACCESS_DENIED', 'Restricted sessions do not execute SQL writes',
      );
    }
    const statement = parseSql(sql, this.#limits);
    const signal = executionSignal(options.signal, this.#limits);
    try {
      if (
        statement.type === 'create-table' ||
        statement.type === 'create-view' ||
        statement.type === 'create-namespace'
      ) {
        return await createCatalogObject(
          this.#tables,
          this.#catalogs,
          statement,
          { ...options, signal },
          this.#limits,
        );
      }
      if (statement.type === 'drop-table') {
        return await dropCatalogTable(
          this.#catalogs,
          statement,
          { ...options, signal },
        );
      }
      const parameters = options.parameters ?? [];
      if (
        statement.type === 'alter-table' ||
        statement.type === 'call-statement'
      ) {
        return await this.#manage(statement, parameters, signal);
      }
      if (!('target' in statement)) {
        throw new SqlError('INVALID_OPERATION', 'Expected a write statement');
      }
      const tables = await resolveTables(
        this.#tables,
        this.#catalogs,
        statement,
        signal,
        this.#limits,
      );
      const target = resolvedTable(tables, statement.target);
      const planner = new SessionPlanner(tables, this.#limits);
      const { mutateRows, insertRows } = await import('./session-writes.ts');
      signal?.throwIfAborted();
      return statement.type === 'insert'
        ? await insertRows(statement, target, planner, parameters, signal)
        : await mutateRows(
          statement,
          target,
          planner,
          parameters,
          signal,
          options.update,
        );
    } finally {
      disposeLinkedAbortSignal(signal);
    }
  }

  async #manage(
    statement: AlterTableStatement | CallStatement,
    parameters: SqlRow,
    signal?: AbortSignal,
  ): Promise<ExecuteResult> {
    const { target, action } = statement.type === 'alter-table' ? statement
      : resolveProcedure(statement, parameters, this.#catalogs);
    if (action.type === 'register-table') {
      const { registerCatalogTable } = await import(
        './session-register-table.ts'
      );
      signal?.throwIfAborted();
      return registerCatalogTable(
        this.#catalogs, target, action.metadataLocation, signal,
      );
    }
    const tables = await resolveTables(
      this.#tables,
      this.#catalogs,
      {
        type: 'select',
        columns: [],
        from: [{ type: 'table', name: target }],
      },
      signal,
      this.#limits,
    );
    const name = tableName(target);
    const table = resolvedTable(tables, target);
    if (!table?.manage) {
      throw new SqlError(
        table ? 'UNSUPPORTED_FEATURE' : 'TABLE_NOT_FOUND',
        table
          ? 'Table management is unavailable: ' + name
          : 'Unknown table: ' + name,
      );
    }
    signal?.throwIfAborted();
    const {
      status = 'applied',
      metadataLocation,
      orphanFileCleanup,
    } = await table.manage(
      action,
      parameters,
      signal,
    );
    return statement.type === 'alter-table'
      ? { kind: 'ddl', command: 'alter-table', status, metadataLocation }
      : {
        kind: 'maintenance',
        metadataLocation,
        ...(orphanFileCleanup && { orphanFileCleanup }),
      };
  }

  #readStatement(sql: string): Statement {
    const statement = parseSql(sql, this.#limits);
    if (
      this.#restricted &&
      !isQuery(statement) && statement.type !== 'explain-analyze'
    ) {
      throw new SqlError(
        'ACCESS_DENIED', 'Restricted sessions require a read query',
      );
    }
    return statement;
  }

  #queryPlan(
    tables: TableRegistry,
    statement: Statement,
    parameters: SqlRow,
    planningStarted?: number,
    maxResultRows = this.#limits.maxResultRows,
  ): Relation {
    const planner = new SessionPlanner(tables, this.#limits, this.#restricted);

    if (statement.type === 'show') {
      return showCatalog(this.#catalogs, statement);
    }
    if (statement.type === 'explain-analyze') {
      const relation = planner.plan(statement.query, parameters, new Map());
      const planningMs = planningStarted === undefined
        ? undefined : performance.now() - planningStarted;
      return analyzeRelation(
        relation, planningMs, maxResultRows,
      );
    }
    if (!isQuery(statement)) {
      throw new SqlWriteModeError();
    }
    return planner.plan(statement, parameters, new Map());
  }
}
