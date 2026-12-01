import { invalidArgument, SqlError } from '../../shared/errors.ts';
import {
  columnAccess,
  compileExpression,
  conjunction,
  expressionType,
  findColumnAccess,
  readColumn,
} from '../../expression/expression.ts';
import type {
  Evaluate,
  ExpressionContext,
  ScopeColumn,
} from '../../expression/expression.ts';
import { requireValue } from '../../shared/require-value.ts';
import type { Relation } from '../../query-plan/plan.ts';
import type { Expr, SelectFromStatement } from '../../parser/ast.ts';
import type { IcebergFieldType } from '../../table-source/source.ts';
import { bindCorrelated } from './subquery-bind.ts';
import type {
  CorrelatedExecution,
  RestrictedKey,
} from './subquery-bind.ts';
import {
  aggregateOrder,
  differingColumn,
  hasProjectionAggregate,
  refs,
} from './subquery-expressions.ts';
import type {
  Correlation,
  PlanQuery,
  Resolver,
  Subquery,
} from './subquery-types.ts';
import { checkComparable, comparisonCoercion } from '../../values/values.ts';
import type { SqlRow, SqlType } from '../../values/values.ts';
import { outputColumn } from '../../query-plan/output-column.ts';
import { windowCalls } from '../window/window.ts';

function normalizeMatches(
  matches: readonly Correlation[],
  innerContext: ExpressionContext,
  outerContext: ExpressionContext,
) {
  const unknownKeys: boolean[] = [];
  const normalized = matches.map(({ inner, outer }): Correlation => {
    const left = expressionType(inner, innerContext);
    const right = expressionType(outer, outerContext);
    checkComparable(left, right);
    unknownKeys.push(left === 'unknown' || right === 'unknown');
    if (left === right || left === 'unknown' || right === 'unknown') {
      return { inner, outer };
    }
    const target = comparisonCoercion([left, right]);
    if (!target) {
      return { inner, outer };
    }
    return {
      inner:
        left === target
          ? inner
          : { type: 'cast', operand: inner, to: { name: target } },
      outer:
        right === target
          ? outer
          : { type: 'cast', operand: outer, to: { name: target } },
    };
  });
  return { normalized, unknownKeys };
}

function resultColumn(
  relation: Relation,
  index: number,
  deferred: Expr | undefined,
  context: ExpressionContext,
) {
  return deferred
    ? outputColumn('', deferred, context)
    : requireValue(relation.columns[index], 'Missing subquery slot');
}

function correlatedOutput(
  isExists: boolean,
  ungrouped: Relation | undefined,
  grouped: Relation,
  keyCount: number,
  deferred: Expr | undefined,
  context: ExpressionContext,
) {
  if (!isExists) {
    return ungrouped
      ? resultColumn(ungrouped, 0, undefined, context)
      : resultColumn(grouped, keyCount, deferred, context);
  }
}

function membershipCoercion(operand: SqlType | undefined, result: SqlType) {
  if (operand) {
    checkComparable(operand, result);
    return comparisonCoercion([operand, result]);
  }
}

function residualScope(
  matches: readonly Correlation[],
  residual: readonly Expr[],
  deferred: Expr | undefined,
  inner: readonly ScopeColumn[],
  outer: readonly ScopeColumn[],
  parameters: SqlRow,
) {
  const scope: ScopeColumn[] = [];
  const computed = new Map<Expr, Evaluate>();
  const referenceTypes = new Map<Expr, SqlType>();
  const referenceFieldTypes = new Map<Expr, IcebergFieldType>();
  const projectedRefs: Expr[] = [];
  const outerExpressions = matches.map(({ outer }) => outer);
  for (const expression of [...residual, ...(deferred ? [deferred] : [])]) {
    for (const reference of refs(expression)) {
      if (computed.has(reference)) {
        continue;
      }
      const local = findColumnAccess(inner, reference);
      if (local) {
        const { column } = local;
        const index = outer.length + scope.length;
        scope.push(column);
        projectedRefs.push(reference);
        computed.set(reference, (row) =>
          requireValue(row[index], 'Missing correlated column'),
        );
        referenceTypes.set(reference, column.type);
        const fieldType = column.icebergFieldType ?? column.icebergType;
        if (fieldType !== undefined) {
          referenceFieldTypes.set(reference, fieldType);
        }
      } else {
        const access = columnAccess(outer, reference);
        computed.set(reference, readColumn(access));
        referenceTypes.set(reference, access.column.type);
        const fieldType =
          access.column.icebergFieldType ?? access.column.icebergType;
        if (fieldType !== undefined) {
          referenceFieldTypes.set(reference, fieldType);
        }
        outerExpressions.push(reference);
      }
    }
  }
  const context = {
    columns: [...outer, ...scope],
    parameters,
    computed,
    referenceTypes,
    referenceFieldTypes,
  };
  return { context, projectedRefs, outerExpressions };
}

function chooseRestrictedKey(
  statement: SelectFromStatement,
  normalized: readonly Correlation[],
  inner: readonly ScopeColumn[],
  outerContext: ExpressionContext,
): RestrictedKey | undefined {
  const sources = statement.from;
  if (
    !sources?.length ||
    sources.some((from) =>
      from.type !== 'table' ||
      (from.join && (
        from.join.on || from.join.using || from.join.natural ||
        !['INNER JOIN', 'CROSS JOIN'].includes(from.join.type)
      )),
    )
  ) {
    return;
  }
  let selected: RestrictedKey | undefined;
  for (const [index, match] of normalized.entries()) {
    if (match.inner.type !== 'ref' || match.outer.type !== 'ref') {
      continue;
    }
    const column = columnAccess(inner, match.inner);
    if (column.path.length) {
      continue;
    }
    const keyType = column.column.type;
    if (
      (keyType !== 'integer' && keyType !== 'bigint') ||
      keyType !== expressionType(match.outer, outerContext)
    ) {
      continue;
    }
    const distinct = column.column.distinctValues ?? 0;
    if (!selected || distinct > selected.distinct) {
      selected = { field: match.inner, index, distinct };
    }
  }
  return selected;
}

function checkClauses(
  subquery: Subquery,
  statement: SelectFromStatement,
  residual: readonly Expr[],
): void {
  if (
    statement.limit ||
    statement.groupBy ||
    (statement.distinct && subquery.kind === 'scalar')
  ) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'Unsupported clauses in correlated subquery',
    );
  }
  if (statement.having && residual.length) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'Correlated HAVING requires equality predicates',
    );
  }
  if (windowCalls([
    ...statement.columns.map(({ expr }) => expr),
    ...(statement.orderBy?.map(({ by }) => by) ?? []),
  ]).length) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'Window functions in correlated subqueries are unsupported',
    );
  }
  if (subquery.kind !== 'exists' && statement.columns.length !== 1) {
    const name = subquery.kind === 'scalar' ? 'Scalar' : 'IN';
    throw invalidArgument(`${name} subquery must return exactly one column`);
  }
}

function resolvedExists(
  relation: Relation,
  outerExpressions: readonly Expr[],
): Resolver {
  return {
    type: 'boolean',
    outerExpressions,
    plan: {
      operator: 'Correlated exists',
      detail: 'Ungrouped aggregate',
      inputs: [relation.plan],
    },
    async bind() {
      return () => true;
    },
  };
}

function validateUngrouped(
  statement: SelectFromStatement,
  filters: readonly Expr[],
  plan: PlanQuery,
  aggregateExists: boolean,
): Relation | undefined {
  if (statement.having || aggregateExists) {
    return plan({ ...statement, where: conjunction(filters) });
  }
}

function isAggregate(
  statement: SelectFromStatement,
  orderBy: ReturnType<typeof aggregateOrder>,
): boolean {
  return Boolean(
    statement.having || orderBy?.length || hasProjectionAggregate(statement),
  );
}

function projectedColumns(
  keys: readonly Expr[],
  actual: SelectFromStatement['columns'],
  references: readonly Expr[],
  having: Expr | undefined,
) {
  const columns: SelectFromStatement['columns'] = keys.map((expr) => ({
    expr,
  }));
  if (having) {
    const whenPassed = (value: Expr): Expr => ({
      type: 'case', whens: [{ when: having, value }],
    });
    // Keep rejected groups distinct from keys with no input rows.
    for (const item of actual) {
      columns.push({ ...item, expr: whenPassed(item.expr) });
    }
    const havingSlot = columns.length;
    columns.push({ expr: whenPassed({ type: 'boolean', value: true }) });
    return { columns, havingSlot };
  }
  columns.push(...actual, ...references.map((expr) => ({ expr })));
  if (!columns.length) {
    columns.push({ expr: { type: 'integer', value: '1' } });
  }
  return { columns, havingSlot: undefined };
}

export function correlated(
  subquery: Subquery,
  statement: SelectFromStatement,
  matches: readonly Correlation[],
  residual: readonly Expr[],
  filters: readonly Expr[],
  inner: readonly ScopeColumn[],
  outer: readonly ScopeColumn[],
  parameters: SqlRow,
  plan: PlanQuery,
  operandType?: SqlType,
): Resolver {
  checkClauses(subquery, statement, residual);
  const isExists = subquery.kind === 'exists';
  const orderBy = aggregateOrder(statement);
  const hasAggregate = isAggregate(statement, orderBy);
  if (!isExists && hasAggregate && residual.length) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'Correlated aggregates require equality predicates',
    );
  }
  const deferred =
    !isExists && residual.length
      ? requireValue(statement.columns[0], 'Missing subquery projection')
          .expr
      : undefined;
  const outerContext = { columns: outer, parameters };
  const innerContext = { columns: inner, parameters };
  const { normalized, unknownKeys } = normalizeMatches(
    matches,
    innerContext,
    outerContext,
  );
  const { context, projectedRefs, outerExpressions } = residualScope(
    matches,
    residual,
    deferred,
    inner,
    outer,
    parameters,
  );
  const predicate = residual.map((test) =>
    compileExpression(test, context),
  );
  const ungrouped = validateUngrouped(
    statement, filters, plan, hasAggregate && isExists,
  );
  if (ungrouped && !statement.having) {
    return resolvedExists(ungrouped, outerExpressions);
  }
  const keys = normalized.map(({ inner }) => inner);
  const actual = isExists || deferred ? [] : statement.columns;
  const { columns, havingSlot } = projectedColumns(
    keys, actual, projectedRefs, statement.having,
  );
  const query: SelectFromStatement = {
    ...statement,
    where: conjunction(filters),
    having: undefined,
    columns,
    distinct: undefined,
    groupBy: hasAggregate ? { items: keys } : undefined,
    orderBy: havingSlot === undefined ? orderBy : undefined,
  };
  const original = plan(query, hasAggregate, true);
  const project = deferred ? compileExpression(deferred, context) : undefined;
  const output = correlatedOutput(
    isExists, ungrouped, original, keys.length, deferred, context,
  );
  const type = output?.type ?? 'boolean';
  const outerKeys = normalized.map(({ outer }) =>
    compileExpression(outer, outerContext),
  );
  const differing =
    isExists &&
    [...context.referenceTypes.values()].every((type) => type !== 'unknown')
      ? differingColumn(residual, inner, outer)
      : undefined;
  const restrictedKey = chooseRestrictedKey(
    statement,
    normalized,
    inner,
    outerContext,
  );
  const execution: CorrelatedExecution = {
    kind: subquery.kind,
    keyCount: keys.length,
    unknownKeys,
    outerKeys,
    outerWidth: outer.length,
    predicate,
    project,
    comparison: membershipCoercion(operandType, type),
    differing,
    hasAggregate,
    havingSlot,
    restrictedKey,
    original,
    query,
    filters,
    plan,
  };
  return {
    type: subquery.kind === 'scalar' ? type : 'boolean',
    fieldType:
      subquery.kind === 'scalar'
        ? (output?.icebergFieldType ?? output?.icebergType)
        : undefined,
    outerExpressions,
    usesOuterKeySet: Boolean(restrictedKey),
    plan: {
      operator: `Correlated ${subquery.kind}`,
      detail: `${keys.length} equality keys`,
      inputs: [original.plan],
    },
    bind: (signal, outerRows) =>
      bindCorrelated(execution, signal, outerRows),
  };
}
