import type { IcebergFieldType } from '../table-source/source.ts';
import type { Expr } from '../parser/ast.ts';
import type { TypeOf } from './expression-context.ts';

export function valueChoices(expr: Expr): readonly Expr[] | undefined {
  if (expr.type === 'case') {
    const choices = expr.whens.map(({ value }) => value);
    if (expr.else) {
      choices.push(expr.else);
    }
    return choices;
  }
  if (expr.type === 'call') {
    const { name } = expr.function;
    if (name === 'nullif' || name === 'abs' || name === 'round') {
      return expr.args.slice(0, 1);
    }
    if (name === 'if') {
      return expr.args.slice(1);
    }
    if (['coalesce', 'nvl', 'ifnull', 'greatest', 'least'].includes(name)) {
      return expr.args;
    }
    if (expr.over && (name === 'lead' || name === 'lag')) {
      return expr.args.filter((_arg, index) => index === 0 || index === 2);
    }
  }
}

export function floatFieldType(
  expression: Expr,
  typeOf: TypeOf,
  fieldTypeOf: (expression: Expr) => IcebergFieldType | undefined,
): 'float' | undefined {
  if (
    (expression.type === 'double' && expression.float) ||
    (expression.type === 'cast' && expression.to.name === 'float')
  ) {
    return 'float';
  }
  if (expression.type === 'unary' &&
    (expression.op === '+' || expression.op === '-')) {
    const operand = expression.operand;
    return typeOf(operand) === 'double' &&
      fieldTypeOf(operand) === 'float' ? 'float' : undefined;
  }
  const operands = expression.type === 'binary' &&
    (expression.op === '+' || expression.op === '-' ||
      expression.op === '*' || expression.op === '/' ||
      expression.op === '%')
    ? [expression.left, expression.right]
    : valueChoices(expression);
  if (operands?.length) {
    if (expression.type === 'binary' && expression.op === '/') {
      return;
    }
    let hasFloat = false;
    for (const operand of operands) {
      const type = typeOf(operand);
      if (type === 'unknown') {
        continue;
      }
      if (type !== 'double' || fieldTypeOf(operand) !== 'float') {
        return;
      }
      hasFloat = true;
    }
    return hasFloat ? 'float' : undefined;
  }
}
