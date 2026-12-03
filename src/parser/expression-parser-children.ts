import type { Expr, ExprCall } from './ast.ts';

function caseExpressionChildren(
  expression: Extract<Expr, { type: 'case' }>,
): readonly Expr[] {
  return [
    ...(expression.value ? [expression.value] : []),
    ...expression.whens.flatMap(({ when, value }) => [when, value]),
    ...(expression.else ? [expression.else] : []),
  ];
}

function callExpressionChildren(expression: ExprCall): readonly Expr[] {
  const frame = expression.over?.frame;
  return [
    ...expression.args,
    ...(expression.filter ? [expression.filter] : []),
    ...(expression.over?.partitionBy ?? []),
    ...(expression.over?.orderBy ?? []).map(({ by }) => by),
    ...(frame?.start && 'offset' in frame.start
      ? [frame.start.offset]
      : []),
    ...(frame?.end && 'offset' in frame.end
      ? [frame.end.offset]
      : []),
  ];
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
    case 'list':
      return expression.expressions;
    case 'case':
      return caseExpressionChildren(expression);
    case 'extract':
      return [expression.from];
    case 'substring':
      return [
        expression.value,
        ...(expression.from ? [expression.from] : []),
        ...(expression.for ? [expression.for] : []),
      ];
    case 'call':
      return callExpressionChildren(expression);
    default:
      return [];
  }
}
