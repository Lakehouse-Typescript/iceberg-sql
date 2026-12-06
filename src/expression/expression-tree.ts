import { columnAccess, findColumnAccess } from './expression-columns.ts';
import type { ScopeColumn } from './expression-columns.ts';
import { groupingExpressions } from '../parser/ast.ts';
import type { Expr, ExprCall, SelectFromStatement } from '../parser/ast.ts';
import {
  expressionChildren,
  expressionReferences,
  windowExpressions,
} from '../parser/expression-children.ts';
import { aggregateName } from '../query/aggregate/aggregate-functions.ts';
import type { ExpressionContext } from './expression-context.ts';

export { expressionChildren, expressionReferences, windowExpressions };

export function expressionColumnIndices(
  expressions: readonly Expr[],
  columns: readonly ScopeColumn[],
): number[] {
  const indices = new Set<number>();
  for (const expression of expressions) {
    for (const reference of expressionReferences(expression)) {
      if (
        reference.dateFallback &&
        !findColumnAccess(columns, reference)
      ) {
        continue;
      }
      indices.add(columnAccess(columns, reference).index);
    }
  }
  return [...indices];
}

export function isAggregate(
  expression: Expr,
): expression is ExprCall & { over?: undefined } {
  return (
    expression.type === 'call' &&
    !expression.over &&
    aggregateName(expression.function.name) !== undefined
  );
}

export function isConstant(
  expression: Expr,
  context: ExpressionContext,
): boolean {
  if (
    expression.type === 'ref' ||
    context.subqueries?.has(expression) ||
    (expression.type === 'call' &&
      (expression.over || isAggregate(expression)))
  ) {
    return false;
  }
  return expressionChildren(expression).every((child) =>
    isConstant(child, context),
  );
}

export function selectExpressions(
  statement: SelectFromStatement,
  includeSources = false,
): Expr[] {
  return [
    ...statement.columns.map(({ expr }) => expr),
    ...groupingExpressions(statement.groupBy),
    ...(statement.orderBy ?? []).map(({ by }) => by),
    ...(statement.windows ?? []).flatMap(({ specification }) =>
      windowExpressions(specification),
    ),
    ...(includeSources
      ? (statement.from ?? []).flatMap((source) => [
          ...(source.join?.on ? [source.join.on] : []),
          ...(source.type === 'unnest' ? [source.value] : []),
        ])
      : []),
    ...(statement.where ? [statement.where] : []),
    ...(statement.having ? [statement.having] : []),
  ];
}

export function conjunction(expressions: readonly Expr[]): Expr | undefined {
  let result: Expr | undefined;
  for (const item of expressions) {
    result = result
      ? { type: 'binary', op: 'AND', left: result, right: item }
      : item;
  }
  return result;
}

export function expressionKey(
  expression: Expr,
  columns: readonly ScopeColumn[],
): string {
  return JSON.stringify(expression, (_key, value: Expr | undefined) => {
    if (value?.type === 'ref' && value.name !== '*') {
      if (value.dateFallback && !findColumnAccess(columns, value)) {
        return { date: value.dateFallback };
      }
      const { index, path } = columnAccess(columns, value);
      return { column: index, path };
    }
    if (
      value?.type === 'select' ||
      value?.type === 'with' ||
      value?.type === 'values' ||
      value?.type === 'set' ||
      value?.type === 'ordered'
    ) {
      return JSON.stringify(value);
    }
    return value;
  });
}
