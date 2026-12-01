import type { Expr, ExprCall } from '../../parser/ast.ts';
import {
  columnAccess,
  compileExpression,
  expressionChildren,
  expressionKey,
  findColumnAccess,
} from '../../expression/expression.ts';
import type { ExpressionContext } from '../../expression/expression.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';

export function shareArithmetic(
  calls: readonly ExprCall[],
  context: ExpressionContext,
): ExpressionContext {
  const expressions = new Map<string, Expr[]>();
  function visit(expr: Expr): boolean {
    if (context.computed?.has(expr) || context.subqueries?.has(expr)) {
      return false;
    }
    let pure = true;
    for (const child of expressionChildren(expr)) {
      if (!visit(child)) {
        pure = false;
      }
    }
    if (
      expr.type === 'binary' &&
      (expr.op === '+' || expr.op === '-' || expr.op === '*') &&
      pure
    ) {
      const key = expressionKey(expr, context.columns);
      const known = expressions.get(key);
      if (known) {
        known.push(expr);
      } else {
        expressions.set(key, [expr]);
      }
      return true;
    }
    return (
      expr.type === 'ref' ||
      expr.type === 'integer' ||
      expr.type === 'numeric' ||
      expr.type === 'parameter'
    );
  }
  for (const call of calls) {
    for (const arg of call.args) {
      visit(arg);
    }
  }
  const computed = new Map(context.computed);
  const shared = { ...context, computed };
  for (const matches of expressions.values()) {
    const [first, second] = matches;
    if (!first || !second) {
      continue;
    }
    const read = compileExpression(first, shared);
    let previous: SqlRow | undefined;
    let value: SqlValue = null;
    const memoize = (row: SqlRow) => {
      if (row !== previous) {
        value = read(row);
        previous = row;
      }
      return value;
    };
    for (const match of matches) {
      computed.set(match, memoize);
    }
  }
  return shared;
}

export function expressionColumnSlots(
  expressions: readonly Expr[],
  context: ExpressionContext,
): number[] | undefined {
  if (context.computed?.size || context.subqueries?.size) {
    return;
  }
  const slots = new Set<number>();
  function visit(expression: Expr): void {
    if (expression.type === 'ref') {
      if (
        expression.dateFallback &&
        !findColumnAccess(context.columns, expression)
      ) {
        return;
      }
      slots.add(columnAccess(context.columns, expression).index);
      return;
    }
    expressionChildren(expression).forEach(visit);
  }
  expressions.forEach(visit);
  return [...slots];
}
