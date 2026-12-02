import { SqlError } from '../shared/errors.ts';
import type {
  Expr,
  From,
  QName,
  SelectFromStatement,
  SnapshotClause,
  SnapshotRangeClause,
} from '../parser/ast.ts';
import {
  compilePredicate,
  expressionChildren,
  findColumnAccess,
} from '../expression/expression.ts';
import type { ScopeColumn } from '../expression/expression.ts';
import {
  conjunctions,
  explicitJoin,
  impliedConjunctions,
  joinInnerInputs,
  joinRelations,
  localFilters,
  references,
  scanConditions,
  usesOnly,
} from '../query/join/join.ts';
import { singleRow } from '../query-plan/plan.ts';
import type { Relation } from '../query-plan/plan.ts';
import type { SelectInput } from '../query/select/select.ts';
import type { TableProvider } from '../table-source/source.ts';
import { unnestRelation } from './unnest.ts';
import type { SqlRow } from '../values/values.ts';
import {
  partitionDemand,
  remainingWhere,
  projectedColumns,
} from './session-relations.ts';
import type {
  CommonTables,
  DerivedPlanner,
  DrainInput,
  FromInput,
} from './session-plan.ts';
import type { PredicateCandidate } from '../query/join/join.ts';
import {
  innerJoinsReorderable,
  joinConditionsSpanInputs,
} from './join-reorder.ts';
import { requireValue } from '../shared/require-value.ts';
import { referencedColumns } from '../query/subquery/subquery.ts';
import type { BindSource } from './session-scan.ts';
import { createBinding } from './session-scan.ts';
import { applyOuterDimensionBeforeFanout } from './session-from-optimizer.ts';

const maxJoinColumnsForRequiredProjection = 8;

export interface FromEnvironment {
  readonly scanRowsLimited: boolean;
  readonly maxStringLength: number;
  derivedPlanner(
    parameters: SqlRow,
    tables: CommonTables,
    drains: DrainInput,
  ): DerivedPlanner;
  sourceSchema(
    statement: SelectFromStatement,
    parameters: SqlRow,
    tables: CommonTables,
    derived: DerivedPlanner,
    joinKeys?: Set<string>,
  ): ScopeColumn[];
  tableProvider(
    name: QName,
    snapshot: SnapshotClause | undefined,
    parameters: SqlRow,
    range?: SnapshotRangeClause,
  ): TableProvider;
}

export function planFrom(
  statement: SelectFromStatement,
  parameters: SqlRow,
  tables: CommonTables,
  drainsInput: DrainInput,
  boundDerived: DerivedPlanner | undefined,
  environment: FromEnvironment,
): SelectInput {
  const sources = statement.from ?? [];
  const topTerms = conjunctions(statement.where);
  const finish = (input: FromInput) =>
    completeInput(input, statement.where, topTerms);
  if (!sources.length) {
    return finish({ relation: singleRow() });
  }
  const collectPartitions = partitionDemand(statement, drainsInput);
  const lateral = sources.some((from) => from.type === 'unnest');
  const hasJoinFilters = sources.length > 1 && !lateral;
  const whereCandidates = hasJoinFilters
    ? topTerms.flatMap((term, index) => impliedConjunctions(term, index))
    : [];
  const scanFilters = hasJoinFilters
    ? scanConditions(sources, whereCandidates)
    : undefined;
  const { joinTypes: reorderableJoinTypes, withoutOn: reorderWithoutOn } =
    innerJoinsReorderable(sources);
  const joinKeys = sources.some(
    (from) => from.join?.using || from.join?.natural,
  )
    ? new Set<string>()
    : undefined;
  const planDerived =
    boundDerived ??
    environment.derivedPlanner(parameters, tables, collectPartitions);
  const { bind, schema } = createBinding({
    statement,
    parameters,
    tables,
    collectPartitions,
    sources,
    topTerms,
    scanFilters,
    reorder: reorderableJoinTypes,
    joinKeys,
    planDerived,
    environment,
  });
  if (
    sources.some(
      (from) => from.join?.on && !Number.isFinite(references(from.join.on)),
    )
  ) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'Subqueries in JOIN predicates are not supported',
    );
  }
  if (lateral) {
    return finish({
      relation: lateralSource(
        sources, bind, parameters, environment.maxStringLength,
      ),
    });
  }
  const inputs = sources.flatMap((from, index) =>
    from.type === 'unnest' ? [] : [bind(from, index)],
  );
  const inputColumns = inputs.map(({ relation }) => relation.columns);
  const columns = inputColumns.flat();
  const reorder = reorderWithoutOn ||
    (inputs.length > 2 && reorderableJoinTypes && !lateral &&
      joinConditionsSpanInputs(
        sources,
        inputColumns,
        columns,
      ));
  if (inputs.length === 1) {
    return finish(requireValue(inputs[0], 'Expected an input'));
  }
  if (reorder) {
    return finish(
      reorderedSource({
        sources,
        inputs,
        whereCandidates,
        parameters,
        statement,
        topTerms,
        scope: schema(),
        maxStringLength: environment.maxStringLength,
      }),
    );
  }
  const enforced = new Set(
    inputs.flatMap(({ enforced }) => [...(enforced ?? [])]),
  );
  const wholeWherePushed =
    statement.where &&
    topTerms.every((_, index) => enforced.has(index))
      ? true
      : undefined;
  const residualWhere = enforced.size
    ? remainingWhere(topTerms, enforced)
    : statement.where;
  return finish({
    relation: joinInOrder(
      sources,
      inputs.map(({ relation }) => relation),
      parameters,
      { ...statement, where: residualWhere },
      environment.maxStringLength,
    ),
    ...(enforced.size && { enforced }),
    wholeWherePushed,
  });
}

function completeInput(
  { relation: source, enforced, wholeWherePushed, countRows }: FromInput,
  where: Expr | undefined,
  topTerms: readonly Expr[],
): SelectInput {
  let residual: readonly Expr[] = [];
  if (!wholeWherePushed) {
    if (enforced?.size) {
      residual = topTerms.filter((_, index) => !enforced.has(index));
    } else if (where) {
      residual = [where];
    }
  }
  return { source, residual, wholeWherePushed, countRows };
}

function lateralSource(
  sources: readonly From[],
  bind: BindSource,
  parameters: SqlRow,
  maxStringLength: number,
): Relation {
  let previous: Relation | undefined;
  let group: Relation | undefined;
  const cross = (left: Relation | undefined, right: Relation): Relation =>
    left
      ? joinRelations(
          left, right, 'CROSS JOIN', [], parameters, undefined, undefined,
          maxStringLength,
        )
      : right;
  for (const from of sources) {
    if (group && !from.join) {
      previous = cross(previous, group);
      group = undefined;
    }
    if (from.type === 'unnest') {
      group = unnestRelation(
        from,
        group ? cross(previous, group) : (previous ?? singleRow()),
        parameters,
        maxStringLength,
      );
      previous = undefined;
    } else {
      const { relation: next } = bind(from);
      group =
        group && from.join
          ? explicitJoin(
              group, next, from.join, parameters, undefined, maxStringLength,
            )
          : next;
    }
  }
  return cross(previous, requireValue(group, 'Expected a lateral input'));
}

interface ReorderInputs {
  readonly sources: readonly From[];
  readonly inputs: readonly FromInput[];
  readonly whereCandidates: readonly PredicateCandidate[];
  readonly parameters: SqlRow;
  readonly statement: SelectFromStatement;
  readonly topTerms: readonly Expr[];
  readonly scope: readonly ScopeColumn[] | undefined;
  readonly maxStringLength: number;
}

function reorderedSource({
  sources,
  inputs,
  whereCandidates,
  parameters,
  statement,
  topTerms,
  scope,
  maxStringLength,
}: ReorderInputs): FromInput {
  const filtered = inputs.map(({ relation, enforced }) =>
    localFilters(
      relation,
      whereCandidates.filter(
        ({ whereIndex }) =>
          whereIndex === undefined || !enforced?.has(whereIndex),
      ),
      parameters,
      maxStringLength,
    ),
  );
  const wildcard = statement.columns.some(
    ({ expr }) => expr.type === 'ref' && expr.name === '*',
  );
  const columns = filtered.flatMap((input) => input.columns);
  const applied = new Set(
    inputs.flatMap(({ enforced }) => [...(enforced ?? [])]),
  );
  for (const { expression, whereIndex } of whereCandidates) {
    const count = references(expression);
    if (
      (whereIndex !== undefined && applied.has(whereIndex)) ||
      (count > 0 && Number.isFinite(count) && usesOnly(expression, columns))
    ) {
      compilePredicate(expression, {
        columns: scope ?? columns,
        parameters,
        maxStringLength,
      });
      if (whereIndex !== undefined) {
        applied.add(whereIndex);
      }
    }
  }
  let required: Set<ScopeColumn> | undefined;
  if (!wildcard && filtered.length <= maxJoinColumnsForRequiredProjection) {
    const where = remainingWhere(topTerms, applied);
    required = new Set(
      filtered.flatMap(({ columns }) =>
        projectedColumns(
          { ...statement, where },
          columns,
          columns[0]?.qualifier ?? '',
        ),
      ),
    );
  }
  const conditions = [
    ...sources.flatMap((from) =>
      from.join?.on ? conjunctions(from.join.on) : []
    ),
    ...whereCandidates.map(({ expression }) => expression),
  ];
  return {
    relation: joinInnerInputs(
      filtered,
      conditions,
      parameters,
      wildcard,
      required,
      maxStringLength,
    ),
    enforced: applied,
  };
}

function joinInOrder(
  sources: readonly From[],
  inputs: readonly Relation[],
  parameters: SqlRow,
  statement: SelectFromStatement,
  maxStringLength: number,
): Relation {
  const reordered = applyOuterDimensionBeforeFanout(
    sources,
    inputs,
    parameters,
    statement,
    maxStringLength,
  );
  if (reordered) {
    return reordered;
  }
  const groups: Relation[] = [];
  let group = requireValue(inputs[0], 'Expected a join input');
  for (let index = 1; index < inputs.length; index++) {
    const join = requireValue(sources[index], 'Expected a join source').join;
    const next = requireValue(inputs[index], 'Expected a join input');
    if (join) {
      const required =
        (join.type === 'INNER JOIN' || join.type === 'CROSS JOIN') &&
        !join.using &&
        !join.natural
          ? requiredJoinColumns(
              statement,
              [...group.columns, ...next.columns],
              sources,
              inputs,
              index,
            )
          : undefined;
      group = explicitJoin(
        group, next, join, parameters, required, maxStringLength,
      );
    } else {
      groups.push(group);
      group = next;
    }
  }
  groups.push(group);
  if (groups.length === 1) {
    return group;
  }
  const columns = groups.flatMap((relation) => relation.columns);
  const conditions = impliedConjunctions(statement.where)
    .map(({ expression }) => expression)
    .filter(
      (expression) =>
        expression.type === 'binary' &&
        expression.op === '=' &&
        expression.left.type === 'ref' &&
        expression.right.type === 'ref' &&
        usesOnly(expression, columns) &&
        !groups.some((relation) => usesOnly(expression, relation.columns)),
    );
  if (conditions.length) {
    return joinInnerInputs(
      groups, conditions, parameters, true, undefined, maxStringLength,
    );
  }
  return groups.reduce((left, right) =>
    joinRelations(
      left, right, 'CROSS JOIN', [], parameters, undefined, undefined,
      maxStringLength,
    ),
  );
}

function requiredJoinColumns(
  statement: SelectFromStatement,
  columns: readonly ScopeColumn[],
  sources: readonly From[],
  inputs: readonly Relation[],
  joinIndex: number,
): ReadonlySet<ScopeColumn> | undefined {
  if (
    statement.columns.some(
      ({ expr }) => expr.type === 'ref' && expr.name === '*',
    )
  ) {
    return;
  }
  const references = referencedColumns({ ...statement, from: undefined });
  const collect = (expression: Expr) => {
    if (expression.type === 'ref') {
      references.push(expression);
      return;
    }
    expressionChildren(expression).forEach(collect);
  };
  for (let index = joinIndex + 1; index < sources.length; index++) {
    const source = sources[index];
    const join = source?.join;
    if (!join) {
      break;
    }
    if (join.on) {
      collect(join.on);
    }
    for (const column of join.using ?? []) {
      references.push({ type: 'ref', name: column.name });
    }
    if (join.natural) {
      for (const column of inputs[index]?.columns ?? []) {
        references.push({ type: 'ref', name: column.name });
      }
    }
  }
  const required = new Set<ScopeColumn>();
  for (const reference of references) {
    try {
      const access = findColumnAccess(columns, reference);
      const column = access && columns[access.index];
      if (column) {
        required.add(column);
      }
    } catch (error) {
      if (error instanceof SqlError && error.sqlCode === 'AMBIGUOUS_COLUMN') {
        return new Set(columns);
      }
      throw error;
    }
  }
  return required;
}
