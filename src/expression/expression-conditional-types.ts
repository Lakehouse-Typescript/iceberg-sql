import type { Expr, ExprCall } from '../parser/ast.ts';
import { comparisonCoercion, mergeTypes } from '../values/values.ts';
import type { SqlType } from '../values/values.ts';
import type { TypeOf } from './expression-context.ts';

export function conditionalArguments(
  expression: ExprCall,
): readonly Expr[] | undefined {
  switch (expression.function.name) {
    case 'if':
      return expression.args.slice(1);
    case 'coalesce':
    case 'nvl':
    case 'ifnull':
      return expression.args;
  }
}

export function caseBranches(
  expression: Extract<Expr, { type: 'case' }>,
): readonly Expr[] {
  const branches = expression.whens.map(({ value }) => value);
  if (expression.else) {branches.push(expression.else);}
  return branches;
}

export function conditionalType(types: readonly SqlType[]): SqlType {
  return comparisonCoercion(types) ?? types.reduce(mergeTypes, 'unknown');
}

export function caseType(
  expression: Extract<Expr, { type: 'case' }>,
  typeOf: TypeOf,
): SqlType {
  return conditionalType(caseBranches(expression).map(typeOf));
}
