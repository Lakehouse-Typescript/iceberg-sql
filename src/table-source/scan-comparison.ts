import type { Expr, ExprRef } from '../parser/ast.ts';
import type { Comparison } from './scan-literal.ts';
import type { TranslatedPredicate } from './scan-predicate.ts';

export function comparisonReference(expression: Expr): ExprRef | undefined {
  if (expression.type === 'ref') {
    return expression;
  }
  if (
    expression.type === 'cast' && expression.to.name === 'date' &&
    expression.operand.type === 'ref'
  ) {
    return expression.operand;
  }
}

export function comparisonNulls(
  predicate: TranslatedPredicate,
  column: readonly [string],
  op: Comparison,
  nullSafe: boolean,
  checkConstraint: boolean,
): TranslatedPredicate {
  if (checkConstraint && !nullSafe) {
    return { op: 'or', predicates: [predicate, { op: 'is-null', column }] };
  }
  if (op === 'neq') {
    return {
      op: nullSafe ? 'or' : 'and',
      predicates: [
        { op: nullSafe ? 'is-null' : 'not-null', column }, predicate,
      ],
    };
  }
  return predicate;
}
