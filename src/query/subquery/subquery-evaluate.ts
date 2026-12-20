import {
  compileExpression,
  expressionChildren,
  expressionType,
} from '../../expression/expression.ts';
import type {
  Evaluate, ExpressionContext,
} from '../../expression/expression.ts';
import type { Expr } from '../../parser/ast.ts';
import {
  comparisonCoercion, equal, promoteValue, truth,
} from '../../values/values.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';

const preparedEvaluators =
  new WeakMap<ExpressionContext, WeakMap<Expr, Evaluate>>();

function preparedEvaluator(
  expression: Expr,
  context: ExpressionContext,
): Evaluate {
  let byExpression = preparedEvaluators.get(context);
  if (!byExpression) {
    byExpression = new WeakMap();
    preparedEvaluators.set(context, byExpression);
  }
  let evaluator = byExpression.get(expression);
  if (!evaluator) {
    evaluator = compileExpression(expression, context);
    byExpression.set(expression, evaluator);
  }
  return evaluator;
}

function evaluatePrepared(
  expression: Expr,
  row: SqlRow,
  context: ExpressionContext,
): SqlValue {
  return preparedEvaluator(expression, context)(row);
}

export function hasSubqueryExpression(
  expression: Expr,
  context: ExpressionContext,
): boolean {
  if (context.computed?.has(expression)) {
    return false;
  }
  return context.subqueries?.has(expression) === true ||
    expressionChildren(expression).some((child) =>
      hasSubqueryExpression(child, context),
    );
}

function matchesCase(
  expression: Extract<Expr, { type: 'case' }>,
  when: Expr,
  base: SqlValue,
  test: SqlValue,
  context: ExpressionContext,
): boolean {
  if (!expression.value) {
    return truth(test) === true;
  }
  const target = comparisonCoercion([
    expressionType(expression.value, context),
    expressionType(when, context),
  ]);
  return equal(
    target ? promoteValue(base, target) : base,
    target ? promoteValue(test, target) : test,
  ) === true;
}

async function prepareLogical(
  expression: Extract<Expr, { type: 'binary' }>,
  row: SqlRow,
  context: ExpressionContext,
): Promise<void> {
  await prepareSubqueriesInExpression(expression.left, row, context);
  const left = truth(evaluatePrepared(expression.left, row, context));
  if (
    (expression.op === 'AND' && left === false) ||
    (expression.op === 'OR' && left === true)
  ) {
    return;
  }
  await prepareSubqueriesInExpression(expression.right, row, context);
}

async function prepareCase(
  expression: Extract<Expr, { type: 'case' }>,
  row: SqlRow,
  context: ExpressionContext,
): Promise<void> {
  const base = expression.value
    ? preparedEvaluator(expression.value, context)
    : undefined;
  if (expression.value) {
    await prepareSubqueriesInExpression(expression.value, row, context);
  }
  const baseValue = base?.(row) ?? null;
  for (const { when, value } of expression.whens) {
    await prepareSubqueriesInExpression(when, row, context);
    if (
      matchesCase(
        expression,
        when,
        baseValue,
        evaluatePrepared(when, row, context),
        context,
      )
    ) {
      await prepareSubqueriesInExpression(value, row, context);
      return;
    }
  }
  if (expression.else) {
    await prepareSubqueriesInExpression(expression.else, row, context);
  }
}

async function prepareCall(
  expression: Extract<Expr, { type: 'call' }>,
  row: SqlRow,
  context: ExpressionContext,
): Promise<void> {
  const name = expression.function.name;
  if (name === 'if' && expression.args.length === 3) {
    const [condition, yes, no] = expression.args;
    if (condition && yes && no) {
      await prepareSubqueriesInExpression(condition, row, context);
      const branch = truth(evaluatePrepared(condition, row, context)) === true
        ? yes
        : no;
      await prepareSubqueriesInExpression(branch, row, context);
      return;
    }
  }
  if (['coalesce', 'nvl', 'ifnull'].includes(name)) {
    for (const argument of expression.args) {
      await prepareSubqueriesInExpression(argument, row, context);
      if (evaluatePrepared(argument, row, context) !== null) {
        return;
      }
    }
    return;
  }
  await prepareChildren(expression, row, context);
}

async function prepareChildren(
  expression: Expr,
  row: SqlRow,
  context: ExpressionContext,
): Promise<void> {
  for (const child of expressionChildren(expression)) {
    if (hasSubqueryExpression(child, context)) {
      await prepareSubqueriesInExpression(child, row, context);
    } else {
      evaluatePrepared(child, row, context);
    }
  }
}

export async function prepareSubqueriesInExpression(
  expression: Expr,
  row: SqlRow,
  context: ExpressionContext,
): Promise<void> {
  if (!hasSubqueryExpression(expression, context)) {
    return;
  }
  const subquery = context.subqueries?.get(expression);
  if (subquery) {
    if (subquery.operand) {
      await prepareSubqueriesInExpression(subquery.operand, row, context);
    }
    await subquery.prepare(row, context);
    return;
  }
  if (expression.type === 'binary') {
    if (expression.op === 'AND' || expression.op === 'OR') {
      await prepareLogical(expression, row, context);
      return;
    }
  } else if (expression.type === 'case') {
    await prepareCase(expression, row, context);
    return;
  } else if (expression.type === 'call') {
    await prepareCall(expression, row, context);
    return;
  }
  await prepareChildren(expression, row, context);
}

export async function prepareSubqueriesInExpressions(
  expressions: readonly Expr[],
  row: SqlRow,
  context: ExpressionContext,
): Promise<void> {
  for (const expression of expressions) {
    await prepareSubqueriesInExpression(expression, row, context);
  }
}

export async function prepareWhereSubqueries(
  expressions: readonly Expr[],
  row: SqlRow,
  context: ExpressionContext,
): Promise<void> {
  for (const expression of expressions) {
    await prepareSubqueriesInExpression(expression, row, context);
    if (truth(evaluatePrepared(expression, row, context)) !== true) {
      return;
    }
  }
}

export async function prepareAggregateCallSubqueries(
  call: Extract<Expr, { type: 'call' }>,
  row: SqlRow,
  context: ExpressionContext,
): Promise<boolean> {
  if (call.filter) {
    await prepareSubqueriesInExpression(call.filter, row, context);
    if (truth(evaluatePrepared(call.filter, row, context)) !== true) {
      return false;
    }
  }
  for (const argument of call.args) {
    if (argument.type === 'ref' && argument.name === '*') {
      continue;
    }
    await prepareSubqueriesInExpression(argument, row, context);
  }
  for (const { by } of call.withinGroup ?? []) {
    await prepareSubqueriesInExpression(by, row, context);
  }
  return true;
}
