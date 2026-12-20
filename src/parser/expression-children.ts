import type {
  Expr,
  ExprCall,
  ExprRef,
  WindowSpecification,
} from './ast.ts';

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
  return [
    ...expression.args,
    ...(expression.withinGroup ?? []).map(({ by }) => by),
    ...(expression.filter ? [expression.filter] : []),
    ...windowExpressions(expression.over),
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

export function expressionReferences(expression: Expr): ExprRef[] {
  const references: ExprRef[] = [];
  function visit(current: Expr): void {
    if (current.type === 'ref') {
      references.push(current);
      return;
    }
    expressionChildren(current).forEach(visit);
  }
  visit(expression);
  return references;
}
