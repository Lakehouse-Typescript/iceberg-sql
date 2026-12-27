import type { PartitionPredicate } from 'spark-typescript/execution';
import type { Expr } from '../../parser/ast.ts';
import {
  columnAccess, type ExpressionContext,
} from '../../expression/expression.ts';

type Comparison = Extract<PartitionPredicate, { kind: 'compare' }>['op'];

function integerLiteral(expr: Expr): bigint | undefined {
  let negative = false;
  if (expr.type === 'unary' && (expr.op === '-' || expr.op === '+')) {
    negative = expr.op === '-';
    expr = expr.operand;
  }
  if (expr.type !== 'integer') {return;}
  const value = BigInt(expr.value);
  // Larger literals use decimal arithmetic in SQL.
  if (value > (1n << 63n) - 1n) {return;}
  return negative ? -value : value;
}

function comparison(op: string): op is Comparison {
  return ['=', '!=', '<', '<=', '>', '>='].includes(op);
}

export function partitionPredicate(
  expr: Expr, context: ExpressionContext,
): PartitionPredicate | undefined {
  function reference(value: Expr) {
    if (value.type !== 'ref' || value.name === '*') {return;}
    const access = columnAccess(context.columns, value);
    return access.path.length ? undefined : access;
  }
  if (expr.type === 'boolean') {return { kind: 'literal', value: expr.value };}
  if (expr.type === 'ref') {
    const access = reference(expr);
    return access?.column.type === 'boolean'
      ? { kind: 'boolean', slot: access.index } : undefined;
  }
  if (expr.type === 'unary') {
    if (expr.op === 'NOT') {
      const child = partitionPredicate(expr.operand, context);
      return child && { kind: 'not', child };
    }
    if (expr.op === 'IS NULL' || expr.op === 'IS NOT NULL') {
      const access = reference(expr.operand);
      return access && { kind: 'null', slot: access.index,
        negated: expr.op === 'IS NOT NULL' };
    }
    if (expr.op === 'IS TRUE' || expr.op === 'IS NOT TRUE' ||
        expr.op === 'IS FALSE' || expr.op === 'IS NOT FALSE') {
      const child = partitionPredicate(expr.operand, context);
      return child && {
        kind: 'truth', child,
        value: expr.op.endsWith('TRUE'), negated: expr.op.startsWith('IS NOT'),
      };
    }
    return;
  }
  if (expr.type !== 'binary' || expr.quantifier || expr.escape) {return;}
  if (expr.op === 'AND' || expr.op === 'OR') {
    const left = partitionPredicate(expr.left, context);
    const right = partitionPredicate(expr.right, context);
    return left && right &&
      { kind: expr.op === 'AND' ? 'and' : 'or', left, right };
  }
  if (!comparison(expr.op)) {return;}
  if (expr.op === '=' || expr.op === '!=') {
    const pairs: [Expr, Expr][] = [
      [expr.left, expr.right], [expr.right, expr.left],
    ];
    for (const [ref, literal] of pairs) {
      const access = reference(ref);
      if (access && (literal.type === 'string' || literal.type === 'boolean') &&
          access.column.type === literal.type) {
        return { kind: 'equal', slot: access.index,
          value: literal.value, negated: expr.op === '!=' };
      }
    }
  }
  let op = expr.op;
  let access = reference(expr.left);
  let value = integerLiteral(expr.right);
  if (!access || value === undefined) {
    access = reference(expr.right);
    value = integerLiteral(expr.left);
    const reversed: Record<Comparison, Comparison> = {
      '=': '=', '!=': '!=', '<': '>', '<=': '>=', '>': '<', '>=': '<=',
    };
    op = reversed[op];
  }
  if (!access || value === undefined ||
      !['integer', 'bigint'].includes(access.column.type)) {return;}
  return { kind: 'compare', slot: access.index, op, value };
}
