import type { Expr, SelectFromStatement, SelectedColumn } from './sql/ast.ts';
import { collectAggregates, prepareAggregation } from './aggregate.ts';
import { columnIndex, compileExpression, expressionChildren, expressionType, isAggregate, matchesQualifier } from './expression.ts';
import type { Evaluate, ExpressionContext, ScopeColumn } from './expression.ts';
import type { PlanStep, Relation } from './plan.ts';
import { compare, rowKey, sqlNumber, truth } from './values.ts';
import type { SqlRow, SqlValue } from './values.ts';

export function expandColumns(items: readonly SelectedColumn[] | null | undefined, columns: readonly ScopeColumn[]): SelectedColumn[] {
  return (items ?? []).flatMap((item) => {
    const { expr } = item;
    if (expr.type !== 'ref' || expr.name !== '*') return [item];
    const qualifier = expr.table?.name;
    const matching = columns.filter((column) => matchesQualifier(column, expr.table));
    if (!matching.length) throw new Error(`No columns for wildcard${qualifier ? ` ${qualifier}.*` : ''}`);
    return matching.map(({ name, qualifier, namespace }) => ({
      expr: { type: 'ref', name, ...(qualifier ? { table: { name: qualifier, schema: namespace } } : {}) },
    }));
  });
}

export function selectedName({ expr, alias }: SelectedColumn): string {
  if (alias) return alias.name;
  if (expr.type === 'ref') return expr.name;
  if (expr.type === 'call') {
    const name = expr.function.name;
    const [arg] = expr.args;
    if (expr.args.length === 1 && arg.type === 'ref') {
      if (name === 'count' && arg.name === '*') return 'count_star()';
      const reference = arg.table ? `${arg.table.name}.${arg.name}` : arg.name;
      return `${name}(${expr.distinct === 'distinct' ? 'DISTINCT ' : ''}${reference})`;
    }
    return name;
  }
  if (expr.type === 'extract') return 'extract';
  if (expr.type === 'substring') return 'substring';
  return '?column?';
}

function aliasExpression(expression: Expr, items: readonly SelectedColumn[]): Expr {
  if (expression.type === 'integer') {
    const index = Number(expression.value);
    if (!Number.isSafeInteger(index) || index < 1 || index > items.length) throw new Error('SELECT position is out of range: ' + expression.value);
    return items[index - 1].expr;
  }
  if (expression.type === 'ref' && !expression.table) {
    const match = items.find(({ alias }) => alias?.name === expression.name);
    if (match) return match.expr;
  }
  return expression;
}

function validateGrouping(expression: Expr, grouping: readonly Expr[], columns: readonly ScopeColumn[]): void {
  if (isAggregate(expression)) return;
  const signature = JSON.stringify(expression);
  if (grouping.some((key) => JSON.stringify(key) === signature)) return;
  if (expression.type === 'ref') {
    const index = columnIndex(columns, expression);
    if (grouping.some((key) => key.type === 'ref' && columnIndex(columns, key) === index)) return;
    throw new Error(`Column ${expression.name} must appear in GROUP BY or be aggregated`);
  }
  expressionChildren(expression).forEach((child) => validateGrouping(child, grouping, columns));
}

async function* filter(input: AsyncIterable<SqlRow>, predicate: Evaluate): AsyncGenerator<SqlRow> {
  for await (const row of input) if (truth(predicate(row)) === true) yield row;
}

interface OrderKey {
  readonly evaluate: Evaluate;
  readonly direction: number;
  readonly nullsFirst: boolean;
}

function compareOrder(left: SqlRow, right: SqlRow, order: readonly OrderKey[]): number {
  for (let i = 0; i < order.length; i++) {
    const a = left[i];
    const b = right[i];
    const { direction, nullsFirst } = order[i];
    if (a === null || b === null) {
      if (a === b) continue;
      return (a === null) === nullsFirst ? -1 : 1;
    }
    const result = compare(a, b);
    if (result) return result * direction;
  }
  return 0;
}

function bound(expression: Expr | null | undefined, context: ExpressionContext, fallback: number): number {
  if (!expression) return fallback;
  const value = compileExpression(expression, { ...context, columns: [] })([]);
  if (value === null) return fallback;
  const amount = sqlNumber(value);
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('LIMIT and OFFSET must be nonnegative safe integers');
  return amount;
}

export function selectRelation(statement: SelectFromStatement, source: Relation, parameters: SqlRow, computed?: ReadonlyMap<Expr, Evaluate>): Relation {
  const items = expandColumns(statement.columns, source.columns);
  if (!items.length) throw new Error('SELECT requires at least one column');
  const context: ExpressionContext = { columns: source.columns, parameters, computed };
  const grouping = (statement.groupBy ?? []).map((expression) => aliasExpression(expression, items));
  const orderItems = (statement.orderBy ?? []).map((item) => ({ ...item, by: aliasExpression(item.by, items) }));
  const resultExpressions = [...items.map(({ expr }) => expr), ...orderItems.map(({ by }) => by)];
  if (statement.having) resultExpressions.push(statement.having);
  const calls = collectAggregates(resultExpressions);
  const aggregation = grouping.length || calls.length || statement.having
    ? prepareAggregation(grouping, calls, context)
    : undefined;
  if (aggregation) resultExpressions.forEach((expression) => validateGrouping(expression, grouping, source.columns));
  const resultContext = aggregation?.context ?? context;
  const predicate = statement.where ? compileExpression(statement.where, context) : undefined;
  const having = statement.having ? compileExpression(statement.having, resultContext) : undefined;
  const projections = items.map(({ expr }) => compileExpression(expr, resultContext));
  const order: OrderKey[] = orderItems.map(({ by, order, nulls }) => ({
    evaluate: compileExpression(by, resultContext), direction: order === 'DESC' ? -1 : 1, nullsFirst: nulls === 'FIRST',
  }));
  const limit = bound(statement.limit?.limit, context, Infinity);
  const offset = bound(statement.limit?.offset, context, 0);
  const distinct = statement.distinct === 'distinct';
  const columns = items.map((item) => ({ name: selectedName(item), type: expressionType(item.expr, source.columns) }));
  let plan: PlanStep = source.plan;
  const wrap = (operator: string, detail?: string) => { plan = { operator, detail, inputs: [plan] }; };
  if (predicate) wrap('Filter');
  if (aggregation) wrap('Aggregate', `${grouping.length} keys, ${calls.length} aggregate expressions`);
  if (having) wrap('Having');
  wrap('Project', columns.map(({ name }) => name).join(', '));
  if (distinct) wrap('Distinct');
  if (order.length) wrap('Sort');
  if (limit !== Infinity || offset) wrap('Limit', `${limit}, offset ${offset}`);
  return {
    columns,
    estimatedRows: limit === Infinity ? source.estimatedRows : Math.min(limit, source.estimatedRows ?? limit),
    plan,
    async *rows(signal) {
      if (!limit) return;
      let input = source.rows(signal);
      if (predicate) input = filter(input, predicate);
      if (aggregation) input = aggregation.execute(input);
      if (having) input = filter(input, having);
      const seen = distinct ? new Set<string>() : undefined;
      const sorted: { row: SqlRow; order: SqlValue[] }[] = [];
      let emitted = 0;
      let skipped = 0;
      for await (const row of input) {
        const result = projections.map((project) => project(row));
        if (seen) {
          const key = rowKey(result);
          if (seen.has(key)) continue;
          seen.add(key);
        }
        if (order.length) {
          sorted.push({ row: result, order: order.map(({ evaluate }) => evaluate(row)) });
          continue;
        }
        if (skipped++ < offset) continue;
        yield result;
        if (++emitted === limit) return;
      }
      if (!order.length) return;
      sorted.sort((left, right) => compareOrder(left.order, right.order, order));
      for (let index = offset; index < sorted.length && emitted < limit; index++, emitted++) {
        signal?.throwIfAborted();
        yield sorted[index].row;
      }
    },
  };
}
