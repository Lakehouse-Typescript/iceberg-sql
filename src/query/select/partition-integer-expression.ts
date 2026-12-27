import type { PartitionIntegerExpression } from 'spark-typescript/execution';
import type { Expr } from '../../parser/ast.ts';
import {
  columnAccess, expressionType, type ExpressionContext,
} from '../../expression/expression.ts';

export function partitionIntegerExpression(
  expr: Expr, context: ExpressionContext,
): PartitionIntegerExpression | undefined {
  const type = expressionType(expr, context);
  if (type !== 'integer' && type !== 'bigint') {return;}
  if (expr.type === 'ref' && expr.name !== '*') {
    const access = columnAccess(context.columns, expr);
    return access.path.length ? undefined : { kind: 'slot',
      slot: access.index, type };
  }
  if (expr.type === 'integer') {
    const value = BigInt(expr.value);
    const bits = type === 'integer' ? 32 : 64;
    if (BigInt.asIntN(bits, value) !== value) {return;}
    return { kind: 'literal', value, type };
  }
  if (expr.type === 'unary' && (expr.op === '+' || expr.op === '-')) {
    const operand = partitionIntegerExpression(expr.operand, context);
    if (!operand) {return;}
    return expr.op === '+' ? operand : {
      kind: 'binary', op: '-', type,
      left: { kind: 'literal', value: 0n, type }, right: operand,
    };
  }
  if (expr.type !== 'binary' || expr.quantifier || expr.escape ||
      (expr.op !== '+' && expr.op !== '-' && expr.op !== '*')) {return;}
  const left = partitionIntegerExpression(expr.left, context);
  const right = partitionIntegerExpression(expr.right, context);
  return left && right && { kind: 'binary', op: expr.op, type, left, right };
}
