import { invalidArgument, SqlError } from '../shared/errors.ts';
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
import type { SqlRow } from '../values/values.ts';
import { abortableRows } from './session-relations.ts';
import { memoryEstimateBytes } from '../runtime/memory-estimates.ts';
import type { CatalogBinding, TableRegistry } from './session-catalogs.ts';
import {
  resolveTables,
  showCatalog,
  createCatalogObject,
  dropCatalogTable,
} from './session-catalogs.ts';
import { mutateRows, insertRows } from './session-writes.ts';
import { registerCatalogTable } from './session-register-table.ts';
import type { RegisterTableResult } from './session-register-table.ts';
import { SessionPlanner } from './session-plan.ts';
import { resolveLimits } from '../runtime/limits.ts';
import type {
  ResolvedSqlLimits, SqlSessionOptions,
} from '../runtime/limits.ts';
import { executionSignal, workingMemory } from '../runtime/working-memory.ts';
import {
  checkResultRows, effectiveResultRowsLimit,
} from '../runtime/query-limits.ts';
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

export interface QueryStream {
  readonly columns: readonly IcebergColumn[];
  /** A single-pass cursor. Call stream() again to rerun the query. */
  readonly rows: AsyncGenerator<SqlRow, void, unknown>;
}

interface OpenedQueryStream {
  readonly columns: readonly IcebergColumn[];
  rows(signal?: AbortSignal): AsyncIterable<SqlRow, unknown, unknown>;
}

type DdlCommand =
  | 'create-namespace'
  | 'create-table'
  | 'create-view'
  | 'create-table-as'
  | 'create-or-replace-table-as'
  | 'drop-table'
  | 'alter-table';

async function* releaseExecutionSignalOnCompletion(
  rows: OpenedQueryStream['rows'],
  parentSignal: AbortSignal | undefined,
  limits: ResolvedSqlLimits,
): AsyncGenerator<SqlRow, void, unknown> {
  const signal = executionSignal(parentSignal, limits);
  try {
    for await (const row of rows(signal)) {
      yield row;
    }
  } finally {
    disposeLinkedAbortSignal(signal);
  }
}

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
      this.#restrictedResultLimit(), options.maxResultRows,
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

  async #openStream(
    sql: string,
    parameters: SqlRow,
    signal?: AbortSignal,
    requestLimit?: number,
  ): Promise<OpenedQueryStream> {
    signal?.throwIfAborted();
    const resultLimit = effectiveResultRowsLimit(
      this.#restrictedResultLimit(), requestLimit,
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
    return {
      columns: relation.columns,
      rows: (rowSignal) => {
        const rows = relation.rows(rowSignal);
        return rowSignal || resultLimit !== undefined
          ? abortableRows(rows, rowSignal, resultLimit)
          : rows;
      },
    };
  }

  async query(
    sql: string,
    options: QueryExecutionOptions = {},
  ): Promise<QueryResult> {
    const signal = executionSignal(options.signal, this.#limits);
    const budget = workingMemory(signal);
    try {
      let columns: readonly IcebergColumn[];
      let stream: AsyncIterable<SqlRow, unknown, unknown>;
      if (signal === options.signal) {
        const opened = await this.stream(sql, options);
        columns = opened.columns;
        stream = opened.rows;
      } else {
        const opened = await this.#openStream(
          sql, options.parameters ?? [], signal, options.maxResultRows,
        );
        columns = opened.columns;
        stream = opened.rows(signal);
      }
      const limit = effectiveResultRowsLimit(
        this.#limits.maxResultRows, options.maxResultRows,
      );
      const memory = budget?.reserve('Result');
      const rows: SqlRow[] = [];
      try {
        for await (const row of stream) {
          checkResultRows(limit, rows.length + 1);
          memory?.row(row, memoryEstimateBytes.rowReference);
          rows.push(row);
        }
        return { columns, rows };
      } finally {
        memory?.release();
      }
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

  #restrictedResultLimit(): number | undefined {
    return this.#restricted ? this.#limits.maxResultRows : undefined;
  }

  #queryPlan(
    tables: TableRegistry,
    statement: Statement,
    parameters: SqlRow,
    planningStarted?: number,
    maxResultRows = this.#restrictedResultLimit(),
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
      throw new SqlError(
        'INVALID_OPERATION',
        'Expected one read-only SQL statement',
      );
    }
    return planner.plan(statement, parameters, new Map());
  }
}
