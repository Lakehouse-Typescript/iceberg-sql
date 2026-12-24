import { SqlError } from '../shared/errors.ts';
import type { Expr, From, SelectFromStatement, Name } from '../parser/ast.ts';
import { compilePredicate } from '../expression/expression.ts';
import type { ScopeColumn } from '../expression/expression.ts';
import { localScanConditions } from '../query/join/join.ts';
import { lowerScan } from '../query-plan/plan.ts';
import type { ScanPlan } from '../query-plan/plan.ts';
import type { RuntimeTableProvider } from '../table-source/source.ts';
import { translatePredicate } from '../table-source/scan-predicate.ts';
import type {
  ScanPredicate,
  TranslatedPredicate,
} from '../table-source/scan-predicate.ts';
import { tableName } from './table-references.ts';
import { identifierKey } from '../parser/identifiers.ts';
import type { SqlRow } from '../values/values.ts';
import {
  remainingWhere,
  projectedColumns,
  projectInput,
  rename,
} from './session-relations.ts';
import type {
  CommonTables,
  DerivedPlanner,
  DrainInput,
  FromInput,
} from './session-plan.ts';
import type { PredicateCandidate } from '../query/join/join.ts';
import type { FromEnvironment } from './session-from.ts';

export type BindSource = (
  from: Exclude<From, { type: 'unnest' }>,
  index?: number,
) => FromInput;

interface ScanBinding {
  readonly statement: SelectFromStatement;
  readonly parameters: SqlRow;
  readonly tables: CommonTables;
  readonly collectPartitions: DrainInput;
  readonly sources: readonly From[];
  readonly topTerms: readonly Expr[];
  readonly scanFilters:
    readonly (readonly PredicateCandidate[])[] | undefined;
  readonly reorder: boolean;
  readonly joinKeys: Set<string> | undefined;
  readonly planDerived: DerivedPlanner;
  readonly environment: FromEnvironment;
}

export function createBinding(options: ScanBinding) {
  const {
    joinKeys,
    environment,
    statement,
    parameters,
    tables,
    planDerived,
  } = options;
  let scope =
    joinKeys &&
    environment.sourceSchema(
      statement,
      parameters,
      tables,
      planDerived,
      joinKeys,
    );
  return {
    bind(from: Exclude<From, { type: 'unnest' }>, index?: number) {
      return bindSource(from, index, options, () => {
        scope ??= environment.sourceSchema(
          statement,
          parameters,
          tables,
          planDerived,
        );
        return scope;
      });
    },
    schema: () => scope,
  };
}

function bindSource(
  from: Exclude<From, { type: 'unnest' }>,
  index: number | undefined,
  options: ScanBinding,
  schema: () => readonly ScopeColumn[],
): FromInput {
  const {
    statement,
    parameters,
    tables,
    environment,
    planDerived,
    joinKeys,
    collectPartitions,
  } = options;
  if (from.type === 'statement') {
    return {
      relation: projectInput(
        statement,
        planDerived(from),
        from.alias,
        joinKeys,
      ),
    };
  }
  const name = tableName(from.name);
  const qualifier = from.name.alias ?? from.name.name;
  const namespace =
    from.name.alias === undefined ? from.name.schema : undefined;
  const common =
    !from.name.rangeArgs && from.name.schema === undefined
      ? tables.get(identifierKey(from.name.name))
      : undefined;
  if (common) {
    if (from.snapshot || from.range) {
      throw new SqlError(
        'INVALID_OPERATION',
        `Snapshot selection requires an Iceberg table: ${name}`,
      );
    }
    return { relation: rename(common, qualifier, from.name.columnNames) };
  }
  const provider = environment.tableProvider(
    from.name,
    from.snapshot,
    parameters,
    from.range,
  );
  const { columns, filter, wholeWherePushed, enforced } = scanInput(
    provider,
    from.name.columnNames,
    qualifier,
    namespace,
    options,
    schema,
    index,
  );
  const scanName = from.range
    ? `TABLE_${from.range.kind.toUpperCase()}(${name})`
    : name;
  const { relation: scan, countRows } = lowerScan({
    provider,
    tableName: scanName,
    qualifier,
    columns,
    filter,
    collectPartitions,
    scanRowsLimited: environment.scanRowsLimited,
  });
  const relation = rename(
    scan,
    qualifier,
    from.name.columnNames,
    namespace,
  );
  return {
    relation,
    enforced,
    wholeWherePushed,
    countRows,
  };
}

function scanInput(
  provider: RuntimeTableProvider,
  aliases: readonly Name[] | undefined,
  qualifier: string,
  namespace: string | undefined,
  options: ScanBinding,
  schema: () => readonly ScopeColumn[],
  index: number | undefined,
) {
  const {
    statement,
    parameters,
    sources,
    topTerms,
    scanFilters,
    joinKeys,
  } = options;
  const enforcedPredicates = new Map<number, ScanPredicate>();
  let wholeWherePushed: true | undefined;
  let filter: ReturnType<typeof translatePredicate>;
  if (provider.supportsPredicatePushdown && !aliases) {
    const scoped = provider.columns.map((column) => ({
      ...column,
      qualifier,
      namespace,
    }));
    if (sources.length === 1) {
      filter = translatePredicate(statement.where, scoped, parameters);
      if (
        provider.exactColumnPredicates &&
        filter?.exact &&
        statement.where
      ) {
        compilePredicate(statement.where, {
          columns: scoped,
          parameters,
          maxStringLength: options.environment.maxStringLength,
        });
        wholeWherePushed = true;
      } else if (provider.exactColumnPredicates && filter) {
        enforceScanTerms(
          topTerms, scoped, parameters, enforcedPredicates,
          options.environment.maxStringLength,
        );
      }
    }
    const terms = index === undefined ? undefined : scanFilters?.[index];
    if (terms?.length) {
      const predicates = joinScanPredicates(
        terms,
        scoped,
        schema(),
        options,
        provider,
        enforcedPredicates,
      );
      const [only] = predicates;
      if (only) {
        const predicate: TranslatedPredicate =
          predicates.length === 1 ? only : { op: 'and', predicates };
        filter = { predicate, exact: false };
      }
    }
  }
  const enforced = enforcedPredicates.size
    ? new Set(enforcedPredicates.keys())
    : undefined;
  let where = statement.where;
  if (wholeWherePushed) {
    where = undefined;
  }
  if (enforced) {
    where = remainingWhere(topTerms, enforced);
  }
  const columns = aliases
    ? provider.columns
    : projectedColumns(
        { ...statement, where },
        provider.columns,
        qualifier,
        joinKeys,
      );
  return {
    columns,
    filter: scanPlanFilter(filter, statement.where, enforcedPredicates),
    wholeWherePushed,
    enforced,
  };
}

function scanPlanFilter(
  filter: ReturnType<typeof translatePredicate>,
  where: Expr | undefined,
  enforced: ReadonlyMap<number, ScanPredicate>,
): ScanPlan['filter'] {
  if (filter?.exact) {
    return { kind: 'exact', predicate: filter.predicate };
  }
  if (filter || where) {
    return {
      kind: 'partial',
      ...(filter && { predicate: filter.predicate }),
      ...(enforced.size && { enforced: [...enforced.values()] }),
    };
  }
  return { kind: 'none' };
}

function enforceScanTerms(
  terms: readonly Expr[],
  columns: readonly ScopeColumn[],
  parameters: SqlRow,
  enforced: Map<number, ScanPredicate>,
  maxStringLength: number,
): void {
  for (const [index, term] of terms.entries()) {
    const translated = translatePredicate(term, columns, parameters);
    if (translated?.exact) {
      compilePredicate(term, {
        columns, parameters,
        maxStringLength,
      });
      enforced.set(index, translated.predicate);
    }
  }
}

function joinScanPredicates(
  terms: readonly PredicateCandidate[],
  columns: readonly ScopeColumn[],
  scope: readonly ScopeColumn[],
  options: ScanBinding,
  provider: RuntimeTableProvider,
  enforced: Map<number, ScanPredicate>,
): TranslatedPredicate[] {
  const { joinKeys, parameters } = options;
  return localScanConditions(terms, columns, scope, joinKeys).flatMap(
    ({ expression, whereIndex }) => {
      const translated = translatePredicate(
        expression,
        columns,
        parameters,
      );
      if (
        provider.exactColumnPredicates &&
        translated?.exact &&
        whereIndex !== undefined
      ) {
        compilePredicate(expression, {
          columns, parameters,
          maxStringLength: options.environment.maxStringLength,
        });
        enforced.set(whereIndex, translated.predicate);
      }
      return translated ? [translated.predicate] : [];
    },
  );
}
