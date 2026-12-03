import { columnAccess, findColumnAccess } from './expression-columns.ts';
import type { ScopeColumn } from './expression-columns.ts';
import { groupingExpressions } from '../parser/ast.ts';
import type {
  Expr, ExprCall, SelectFromStatement, WindowSpecification,
} from '../parser/ast.ts';
import { aggregateName } from '../query/aggregate/aggregate-functions.ts';
import type { ExpressionContext } from './expression-context.ts';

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

export function expressionChildren(expression: Expr): readonly Expr[] {
  switch (expression.type) {
    case 'binary':
      return [
        expression.left,
        expression.right,
        ...(expression.escape ? [expression.escape] : []),
      ];
    case 'subscript':
      return [expression.value, expression.index];
    case 'field':
      return [expression.value];
    case 'unary':
    case 'cast':
      return [expression.operand];
    case 'ternary':
      return [expression.value, expression.lo, expression.hi];
    case 'substring':
      return [
        expression.value,
        ...(expression.from ? [expression.from] : []),
        ...(expression.for ? [expression.for] : []),
      ];
    case 'extract':
      return [expression.from];
    case 'case':
      return [
        ...(expression.value ? [expression.value] : []),
        ...expression.whens.flatMap(({ when, value }) => [when, value]),
        ...(expression.else ? [expression.else] : []),
      ];
    case 'call':
      return [
        ...expression.args,
        ...(expression.filter ? [expression.filter] : []),
        ...windowExpressions(expression.over),
      ];
    case 'list':
      return expression.expressions;
    default:
      return [];
  }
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

export function windowExpressions(
  specification?: WindowSpecification,
): Expr[] {
  const { partitionBy = [], orderBy = [], frame } = specification ?? {};
  const frameExpressions = frame
    ? [frame.start, frame.end].flatMap((bound) =>
        'offset' in bound ? [bound.offset] : [],
      )
    : [];
  return [
    ...partitionBy,
    ...orderBy.map(({ by }) => by),
    ...frameExpressions,
  ];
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
