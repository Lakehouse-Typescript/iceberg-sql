import type { Expr, ExprRef, SelectFromStatement, SelectStatement } from 'pgsql-ast-parser';
import { collectAggregates } from './aggregate.ts';
import { columnIndex, compileExpression, expressionChildren } from './expression.ts';
import type { Evaluate, ScopeColumn } from './expression.ts';
import { conjunctions, usesOnly } from './join.ts';
import type { PlanStep, Relation } from './plan.ts';
import { keyPart, rowKey, truth } from './values.ts';
import type { SqlRow, SqlValue } from './values.ts';

type Kind = 'scalar' | 'exists' | 'IN' | 'NOT IN';

interface Subquery {
  readonly expression: Expr;
  readonly statement: SelectStatement;
  readonly kind: Kind;
  readonly operand?: Expr;
}

interface Resolver {
  readonly plan: PlanStep;
  bind(signal?: AbortSignal): Promise<Evaluate>;
}

export function isQuery(expression: Expr): expression is SelectStatement {
  return expression.type === 'select' || expression.type === 'with' || expression.type === 'with recursive' ||
    expression.type === 'values' || expression.type === 'union' || expression.type === 'union all';
}

function selectExpressions(statement: SelectFromStatement): Expr[] {
  const expressions = [
    ...(statement.columns ?? []).map(({ expr }) => expr),
    ...(statement.groupBy ?? []),
    ...(statement.orderBy ?? []).map(({ by }) => by),
    ...(statement.from ?? []).flatMap(({ join }) => join?.on ? [join.on] : []),
  ];
  if (statement.where) expressions.push(statement.where);
  if (statement.having) expressions.push(statement.having);
  return expressions;
}

export function referencedColumns(statement: SelectFromStatement): ExprRef[] {
  const result: ExprRef[] = [];
  function visit(expression: Expr): void {
    if (expression.type === 'ref') result.push(expression);
    else if (expression.type === 'select') selectExpressions(expression).forEach(visit);
    else if (expression.type === 'with') {
      for (const { statement: binding } of expression.bind) if (isQuery(binding as Expr)) visit(binding as Expr);
      if (isQuery(expression.in as Expr)) visit(expression.in as Expr);
    } else if (expression.type === 'union' || expression.type === 'union all') {
      visit(expression.left);
      visit(expression.right);
    } else expressionChildren(expression).forEach(visit);
  }
  selectExpressions(statement).forEach(visit);
  return result;
}

function collect(statement: SelectFromStatement): Subquery[] {
  const result: Subquery[] = [];
  function visit(expression: Expr): void {
    if (expression.type === 'call' && expression.function.name === 'exists' && expression.args.length === 1 && isQuery(expression.args[0])) {
      result.push({ expression, statement: expression.args[0], kind: 'exists' });
    } else if (expression.type === 'binary' && (expression.op === 'IN' || expression.op === 'NOT IN') && isQuery(expression.right)) {
      visit(expression.left);
      result.push({ expression, statement: expression.right, kind: expression.op, operand: expression.left });
    } else if (isQuery(expression)) {
      result.push({ expression, statement: expression, kind: 'scalar' });
    } else expressionChildren(expression).forEach(visit);
  }
  selectExpressions(statement).forEach(visit);
  return result;
}

function refs(expression: Expr): ExprRef[] {
  return expression.type === 'ref' ? [expression] : expressionChildren(expression).flatMap(refs);
}

interface Correlation {
  readonly inner: Expr;
  readonly outer: Expr;
}

function correlation(left: Expr, right: Expr, local: readonly ScopeColumn[], outer: readonly ScopeColumn[]): Correlation | undefined {
  const outerOnly = (expression: Expr) => {
    const columns = refs(expression);
    return columns.length > 0 && columns.every((column) => !usesOnly(column, local) && usesOnly(column, outer));
  };
  if (usesOnly(left, local) && refs(left).length && outerOnly(right)) return { inner: left, outer: right };
  if (usesOnly(right, local) && refs(right).length && outerOnly(left)) return { inner: right, outer: left };
}

function conjunction(expressions: readonly Expr[]): Expr | undefined {
  let result: Expr | undefined;
  for (const item of expressions) result = result ? { type: 'binary', op: 'AND', left: result, right: item } : item;
  return result;
}

function makeKey(values: SqlRow): string | null {
  if (values.includes(null)) return null;
  return values.length === 1 ? keyPart(values[0]) : rowKey(values);
}

function valueSet(values: readonly SqlValue[], operand: Evaluate, negate: boolean): Evaluate {
  if (!values.length) return () => negate;
  const includesNull = values.includes(null);
  const keys = new Set(values.filter((value) => value !== null).map(keyPart));
  return (row) => {
    const value = operand(row);
    if (value === null) return null;
    if (keys.has(keyPart(value))) return !negate;
    return includesNull ? null : negate;
  };
}

function checkScalar(relation: Relation): void {
  if (relation.columns.length !== 1) throw new Error('Scalar and IN subqueries must return exactly one column');
}

function differingColumn(residual: readonly Expr[], inner: readonly ScopeColumn[], outer: readonly ScopeColumn[]): number | undefined {
  if (residual.length !== 1) return undefined;
  const [test] = residual;
  if (test.type !== 'binary' || test.op !== '!=' || test.left.type !== 'ref' || test.right.type !== 'ref') return undefined;
  const leftLocal = usesOnly(test.left, inner);
  const rightLocal = usesOnly(test.right, inner);
  if (leftLocal === rightLocal) return undefined;
  return columnIndex(outer, leftLocal ? test.right : test.left);
}

function uncorrelated(subquery: Subquery, plan: (statement: SelectStatement) => Relation, operand?: Evaluate): Resolver {
  const relation = plan(subquery.statement);
  if (subquery.kind !== 'exists') checkScalar(relation);
  return {
    plan: { operator: `Subquery ${subquery.kind}`, inputs: [relation.plan] },
    async bind(signal) {
      if (subquery.kind === 'exists') {
        for await (const row of relation.rows(signal)) return () => true;
        return () => false;
      }
      const values: SqlValue[] = [];
      for await (const [value] of relation.rows(signal)) {
        values.push(value);
        if (subquery.kind === 'scalar' && values.length > 1) throw new Error('Scalar subquery returned more than one row');
      }
      return operand ? valueSet(values, operand, subquery.kind === 'NOT IN') : () => values[0] ?? null;
    },
  };
}

function correlated(
  subquery: Subquery,
  statement: SelectFromStatement,
  matches: readonly Correlation[],
  residual: readonly Expr[],
  filters: readonly Expr[],
  inner: readonly ScopeColumn[],
  outer: readonly ScopeColumn[],
  parameters: SqlRow,
  plan: (statement: SelectStatement) => Relation,
): Resolver {
  if (statement.limit || statement.groupBy?.length || statement.having || statement.distinct) {
    throw new Error('Correlated subquery requires a selectable equality group');
  }
  const isExists = subquery.kind === 'exists';
  if (!isExists && (residual.length || subquery.kind !== 'scalar')) {
    throw new Error('Unsupported correlated subquery predicate');
  }
  const actual = statement.columns ?? [];
  if (!isExists && actual.length !== 1) throw new Error('Scalar subquery must return exactly one column');
  const hasAggregate = !isExists && collectAggregates(actual.map(({ expr }) => expr)).length > 0;
  const scope: ScopeColumn[] = [];
  const residualRefs = new Map<Expr, Evaluate>();
  const projectedRefs: Expr[] = [];
  for (const test of residual) {
    for (const reference of refs(test)) {
      if (usesOnly(reference, inner)) {
        const column = inner[columnIndex(inner, reference)];
        const index = scope.length;
        scope.push(column);
        projectedRefs.push(reference);
        residualRefs.set(reference, (row) => row[outer.length + index]);
      } else {
        const index = columnIndex(outer, reference);
        residualRefs.set(reference, (row) => row[index]);
      }
    }
  }
  const keys = matches.map(({ inner }) => inner);
  const query: SelectFromStatement = {
    ...statement,
    where: conjunction(filters),
    columns: [...keys.map((expr) => ({ expr })), ...(isExists ? projectedRefs.map((expr) => ({ expr })) : actual)],
    groupBy: hasAggregate ? keys : undefined,
    orderBy: undefined,
  };
  const relation = plan(query);
  const outerKeys = matches.map(({ outer: expression }) => compileExpression(expression, { columns: outer, parameters }));
  const predicate = residual.map((test) => compileExpression(test, { columns: [...outer, ...scope], parameters, computed: residualRefs }));
  const keyOfOuter = (row: SqlRow) => makeKey(outerKeys.map((evaluate) => evaluate(row)));
  const keyOfInner = (row: SqlRow) => makeKey(row.slice(0, keys.length));
  const differing = isExists ? differingColumn(residual, inner, outer) : undefined;
  return {
    plan: { operator: `Correlated ${subquery.kind}`, detail: `${keys.length} equality keys`, inputs: [relation.plan] },
    async bind(signal) {
      if (isExists && predicate.length === 0) {
        const groups = new Set<string>();
        for await (const row of relation.rows(signal)) {
          const key = keyOfInner(row);
          if (key !== null) groups.add(key);
        }
        return (row) => {
          const key = keyOfOuter(row);
          return key !== null && groups.has(key);
        };
      }
      if (differing !== undefined) {
        // One witness per key is sufficient until a second distinct value makes any non-null probe match.
        const different = Symbol();
        const groups = new Map<string, string | typeof different>();
        for await (const row of relation.rows(signal)) {
          const key = keyOfInner(row);
          const value = row[keys.length];
          if (key === null || value === null) continue;
          const previous = groups.get(key);
          if (previous === different) continue;
          const witness = keyPart(value);
          if (previous === undefined) groups.set(key, witness);
          else if (previous !== witness) groups.set(key, different);
        }
        return (row) => {
          const value = row[differing];
          const key = keyOfOuter(row);
          if (key === null || value === null) return false;
          const witness = groups.get(key);
          return witness !== undefined && (witness === different || witness !== keyPart(value));
        };
      }
      if (isExists) {
        const groups = new Map<string, SqlRow[]>();
        for await (const row of relation.rows(signal)) {
          const key = keyOfInner(row);
          if (key === null) continue;
          const values = row.slice(keys.length);
          const bucket = groups.get(key);
          if (bucket) bucket.push(values);
          else groups.set(key, [values]);
        }
        return (row) => {
          const key = keyOfOuter(row);
          const candidates = key === null ? undefined : groups.get(key);
          return candidates?.some((candidate) => {
            const values = [...row.slice(0, outer.length), ...candidate];
            return predicate.every((test) => truth(test(values)) === true);
          }) ?? false;
        };
      }
      const values = new Map<string, SqlValue>();
      const multiple = new Set<string>();
      for await (const row of relation.rows(signal)) {
        const key = keyOfInner(row);
        if (key === null) continue;
        if (values.has(key)) multiple.add(key);
        values.set(key, row[keys.length]);
      }
      return (row) => {
        const key = keyOfOuter(row);
        if (key === null) return null;
        if (multiple.has(key)) throw new Error('Scalar subquery returned more than one row');
        return values.get(key) ?? null;
      };
    },
  };
}

export function prepareSubqueries(
  statement: SelectFromStatement,
  source: Relation,
  parameters: SqlRow,
  schema: (statement: SelectFromStatement) => readonly ScopeColumn[],
  plan: (statement: SelectStatement) => Relation,
): { source: Relation; computed: ReadonlyMap<Expr, Evaluate> } {
  const computed = new Map<Expr, Evaluate>();
  const entries = collect(statement).map((subquery) => {
    const { statement } = subquery;
    let evaluate: Evaluate;
    computed.set(subquery.expression, (row) => evaluate(row));
    const operand = subquery.operand ? compileExpression(subquery.operand, { columns: source.columns, parameters, computed }) : undefined;
    let resolver: Resolver | undefined;
    if (statement.type === 'select') {
      const local = schema(statement);
      const keys: Correlation[] = [];
      const residual: Expr[] = [];
      const filters: Expr[] = [];
      for (const test of conjunctions(statement.where)) {
        if (usesOnly(test, local)) {
          filters.push(test);
          continue;
        }
        const key = test.type === 'binary' && test.op === '='
          ? correlation(test.left, test.right, local, source.columns)
          : undefined;
        if (key) keys.push(key);
        else residual.push(test);
      }
      if (keys.length) resolver = correlated(subquery, statement, keys, residual, filters, local, source.columns, parameters, plan);
      else if (residual.some((test) => refs(test).some((ref) => !usesOnly(ref, local) && usesOnly(ref, source.columns)))) {
        throw new Error('Correlated subquery requires an equality key');
      }
    }
    resolver ??= uncorrelated(subquery, plan, operand);
    return { resolver, async bind(signal?: AbortSignal) { evaluate = await resolver.bind(signal); } };
  });
  if (!entries.length) return { source, computed };
  let ready: Promise<void> | undefined;
  return {
    computed,
    source: {
      ...source,
      plan: { operator: 'BindSubqueries', inputs: [source.plan, ...entries.map(({ resolver }) => resolver.plan)] },
      async *rows(signal) {
        ready ??= (async () => { for (const entry of entries) await entry.bind(signal); })();
        await ready;
        yield* source.rows(signal);
      },
    },
  };
}
