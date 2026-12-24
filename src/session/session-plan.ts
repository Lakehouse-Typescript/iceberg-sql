import { rangeSource } from '../table-source/range.ts';
import { SqlError } from '../shared/errors.ts';
import type {
  Expr,
  From,
  QName,
  SelectFromStatement,
  SelectStatement,
  SnapshotClause,
  SnapshotRangeClause,
} from '../parser/ast.ts';
import type { ScopeColumn } from '../expression/expression.ts';
import type { SubqueryExpression } from '../expression/expression-context.ts';
import { namedJoinColumns } from '../query/join/join.ts';
import type { ReadCount, Relation } from '../query-plan/plan.ts';
import { selectRelation } from '../query/select/select.ts';
import type { SelectInput } from '../query/select/select.ts';
import type { RuntimeTableProvider } from '../table-source/source.ts';
import type {
  IcebergMetadataTable,
} from '../iceberg/scan/metadata-table-source.ts';
import { prepareSubqueries } from '../query/subquery/subquery.ts';
import type { SubqueryPlanner } from '../query/subquery/subquery.ts';
import { isMetadataTable } from '../iceberg/scan/metadata-table-source.ts';
import {
  snapshotRangeSelection, snapshotSelection,
} from '../iceberg/scan/snapshot-selection.ts';
import { identifierKey } from '../parser/identifiers.ts';
import {
  registeredTableKey,
  resolvedTable,
  tableName,
} from './table-references.ts';
import { orderQuery, setRelation } from './set-operation.ts';
import { unnestColumns } from './unnest.ts';
import type { SqlRow } from '../values/values.ts';
import {
  streamInput,
  drainInput,
  partitionDemand,
  rename,
  valuesRelation,
} from './session-relations.ts';
import type { TableRegistry } from './session-catalogs.ts';
import { planFrom } from './session-from.ts';
import type { ResolvedSqlLimits } from '../runtime/limits.ts';
import { SessionCtePlanner } from './session-cte-planner.ts';
import {
  lowerSelectExplode,
  restrictedTableView,
  selectExplode,
} from './session-plan-explode.ts';

export type CommonTables = ReadonlyMap<string, Relation>;
export type DerivedSource = Extract<From, { type: 'statement' }>;
export type DerivedPlanner = (from: DerivedSource) => Relation;
export type DrainInput = () => boolean;

export interface QueryPlanOptions {
  readonly includeEmptyAggregate?: boolean | undefined;
  readonly drainsInput?: DrainInput | undefined;
  readonly planDerived?: DerivedPlanner | undefined;
}

export interface FromInput {
  readonly relation: Relation;
  readonly enforced?: ReadonlySet<number> | undefined;
  readonly wholeWherePushed?: true | undefined;
  readonly countRows?: ReadCount | undefined;
}

export class SessionPlanner {
  readonly #tables: TableRegistry;
  readonly #limits: ResolvedSqlLimits;
  readonly #restricted: boolean;
  readonly #ctes: SessionCtePlanner;
  readonly #statementProviders = new WeakMap<
    RuntimeTableProvider,
    RuntimeTableProvider
  >();

  constructor(
    tables: TableRegistry,
    limits: ResolvedSqlLimits,
    restricted = false,
  ) {
    this.#tables = tables;
    this.#limits = limits;
    this.#restricted = restricted;
    this.#ctes = new SessionCtePlanner(
      (statement, parameters, scoped) =>
        this.plan(statement, parameters, scoped),
      limits,
    );
  }

  get maxStringLength(): number {
    return this.#limits.maxStringLength;
  }

  prepareMutationSubqueries(
    expression: Expr,
    columns: readonly ScopeColumn[],
    parameters: SqlRow,
  ): ReadonlyMap<Expr, SubqueryExpression> {
    const statement: SelectFromStatement = {
      type: 'select',
      columns: [],
      where: expression,
    };
    const source: Relation = {
      columns,
      plan: { operator: 'MutationPredicate' },
      async *rows() {},
    };
    return prepareSubqueries(
      statement,
      source,
      parameters,
      () => this.#subqueryPlanner(parameters, new Map()),
      () => false,
    ).subqueries;
  }

  plan(
    statement: SelectStatement,
    parameters: SqlRow,
    tables: CommonTables,
    options?: QueryPlanOptions,
  ): Relation {
    switch (statement.type) {
      case 'with':
        return this.#ctes.plan(statement, parameters, tables);
      case 'values':
        return valuesRelation(
          statement, parameters, this.#limits.maxStringLength,
        );
      case 'set': {
        const left = this.plan(statement.left, parameters, tables, {
          drainsInput: options?.drainsInput,
        });
        const right = this.plan(statement.right, parameters, tables, {
          drainsInput:
            statement.operation === 'union'
              ? options?.drainsInput
              : drainInput,
        });
        return setRelation(statement, left, right);
      }
      case 'ordered': {
        const drainsInput = statement.orderBy?.length
          ? drainInput
          : options?.drainsInput;
        return orderQuery(
          statement,
          this.plan(statement.source, parameters, tables, { drainsInput }),
          parameters,
        );
      }
      case 'select': {
        const drainsInput = statement.orderBy?.length
          ? drainInput
          : options?.drainsInput ?? streamInput;
        const generator = selectExplode(statement);
        const input = this.from(
          statement,
          parameters,
          tables,
          drainsInput,
          options?.planDerived,
        );
        const prepared = prepareSubqueries(
          statement,
          input.source,
          parameters,
          () => this.#subqueryPlanner(parameters, tables),
          drainsInput,
        );
        const lowered = generator
          ? lowerSelectExplode(
            statement,
            prepared.source,
            generator,
            parameters,
            this.#limits.maxStringLength,
            prepared.subqueries,
          )
          : { statement, source: prepared.source };
        return selectRelation(
          lowered.statement,
          { ...input, source: lowered.source },
          parameters,
          prepared.subqueries,
          options?.includeEmptyAggregate ?? false,
          this.#limits.maxStringLength,
        );
      }
    }
  }

  #derivedPlanner(
    parameters: SqlRow,
    tables: CommonTables,
    drainsInput: DrainInput,
  ): DerivedPlanner {
    const inputs = new Map<DerivedSource, Relation>();
    return (from) => {
      const existing = inputs.get(from);
      if (existing) {
        return existing;
      }
      const relation = rename(
        this.plan(from.statement, parameters, tables, { drainsInput }),
        from.alias,
        from.columnNames,
      );
      inputs.set(from, relation);
      return relation;
    };
  }

  #subqueryPlanner(
    parameters: SqlRow,
    tables: CommonTables,
  ): SubqueryPlanner {
    // Input schemas determine correlation and scan demand.
    let collectPartitions: DrainInput | undefined;
    const planDerived = this.#derivedPlanner(
      parameters,
      tables,
      () => collectPartitions?.() ?? false,
    );
    return {
      schema: (query) =>
        this.#sourceSchema(query, parameters, tables, planDerived),
      plan: (query, includeEmptyAggregate, drains) => {
        const drainsInput = drains ? drainInput : streamInput;
        if (query.type === 'select') {
          collectPartitions ??= partitionDemand(query, drainsInput);
        }
        return this.plan(query, parameters, tables, {
          includeEmptyAggregate,
          drainsInput,
          planDerived,
        });
      },
    };
  }

  #sourceSchema(
    statement: SelectFromStatement,
    parameters: SqlRow,
    tables: CommonTables,
    planDerived: DerivedPlanner,
    joinKeys?: Set<string>,
  ): ScopeColumn[] {
    const previous: ScopeColumn[] = [];
    let group: readonly ScopeColumn[] = [];
    for (const from of statement.from ?? []) {
      if (!from.join) {
        previous.push(...group);
        group = [];
      }
      if (from.type === 'unnest') {
        const input = [...previous, ...group];
        group = [
          ...input,
          ...unnestColumns(
            from, input, parameters, this.#limits.maxStringLength,
          ),
        ];
        previous.length = 0;
        continue;
      }
      let next: readonly ScopeColumn[];
      if (from.type === 'statement') {
        next = planDerived(from).columns;
      } else {
        const name = tableName(from.name);
        const common =
          !from.name.rangeArgs && from.name.schema === undefined
            ? tables.get(identifierKey(from.name.name))
            : undefined;
        if (common && (from.snapshot || from.range)) {
          throw new SqlError(
            'INVALID_OPERATION',
            `Snapshot selection requires an Iceberg table: ${name}`,
          );
        }
        const table =
          common ??
          this.#tableProvider(
            from.name,
            from.snapshot,
            parameters,
            from.range,
          );
        next = table.columns.map((column, index) => ({
          ...column,
          qualifier: from.name.alias ?? from.name.name,
          namespace:
            from.name.alias === undefined ? from.name.schema : undefined,
          name: from.name.columnNames?.[index]?.name ?? column.name,
        }));
      }
      const named = from.join && namedJoinColumns(group, next, from.join);
      if (named && joinKeys) {
        for (const name of named.names) {
          joinKeys.add(name);
        }
      }
      group = named?.columns ?? [...group, ...next];
    }
    return [...previous, ...group];
  }

  #tableProvider(
    name: QName,
    snapshot: SnapshotClause | undefined,
    parameters: SqlRow,
    range?: SnapshotRangeClause,
  ): RuntimeTableProvider {
    if (name.rangeArgs) {
      if (this.#restricted) {
        throw new SqlError(
          'ACCESS_DENIED',
          'Restricted sessions read only the registered table view',
        );
      }
      return rangeSource(name.rangeArgs);
    }
    const registeredSource = resolvedTable(this.#tables, name);
    const registered = registeredSource
      ? this.#snapshotProvider(registeredSource)
      : undefined;
    if (this.#restricted) {
      if (!registered || snapshot || range) {
        throw new SqlError(
          'ACCESS_DENIED',
          'Restricted sessions read only the registered table view',
        );
      }
      return restrictedTableView(registered);
    }
    const metadata = identifierKey(name.name);
    const provider =
      registered ??
      (name.schema && isMetadataTable(metadata)
        ? this.#metadataTable(name.schema, metadata)
        : undefined);
    if (!provider) {
      throw new SqlError(
        'TABLE_NOT_FOUND',
        `Unknown table: ${tableName(name)}`,
      );
    }
    if (range) {
      if (!provider.snapshotRange) {
        throw new SqlError(
          'UNSUPPORTED_FEATURE',
          `Snapshot ranges are unavailable for table: ${tableName(name)}`,
        );
      }
      return provider.snapshotRange(
        range.kind,
        snapshotRangeSelection(range, parameters),
      );
    }
    if (!snapshot) {
      return provider;
    }
    if (!provider.atSnapshot) {
      throw new SqlError(
        'INVALID_OPERATION',
        `AS OF requires an Iceberg table: ${tableName(name)}`,
      );
    }
    return provider.atSnapshot(snapshotSelection(snapshot, parameters));
  }

  #snapshotProvider(provider: RuntimeTableProvider): RuntimeTableProvider {
    const known = this.#statementProviders.get(provider);
    if (known) {
      return known;
    }
    const snapshot = provider.snapshotForStatement?.() ?? provider;
    this.#statementProviders.set(provider, snapshot);
    return snapshot;
  }

  #metadataTable(
    schema: string,
    name: IcebergMetadataTable,
  ): RuntimeTableProvider | undefined {
    const parent = this.#tables.get(registeredTableKey(schema));
    const snapshot = parent && this.#snapshotProvider(parent);
    if (!snapshot?.metadataTable) {
      return;
    }
    const metadata = snapshot.metadataTable(name);
    if (!metadata) {
      throw new SqlError(
        'UNSUPPORTED_FEATURE',
        `Metadata table ${schema}.${name} is unavailable for this table`,
      );
    }
    return metadata;
  }

  from(
    statement: SelectFromStatement,
    parameters: SqlRow,
    tables: CommonTables,
    drainsInput = streamInput,
    boundDerived?: DerivedPlanner,
  ): SelectInput {
    return planFrom(
      statement,
      parameters,
      tables,
      drainsInput,
      boundDerived,
      {
        scanRowsLimited: this.#limits.maxScannedRows !== undefined,
        maxStringLength: this.#limits.maxStringLength,
        derivedPlanner: (parameters, tables, drains) =>
          this.#derivedPlanner(parameters, tables, drains),
        sourceSchema: (statement, parameters, tables, derived, joinKeys) =>
          this.#sourceSchema(
            statement,
            parameters,
            tables,
            derived,
            joinKeys,
          ),
        tableProvider: (name, snapshot, parameters, range) =>
          this.#tableProvider(name, snapshot, parameters, range),
      },
    );
  }
}
