import { invalidArgument } from '../shared/errors.ts';
import type { Expr } from '../parser/ast.ts';
import { sqlNumber, sqlString } from '../values/values.ts';
import { sparkDoubleString, sparkFloatString } from './expression-cast.ts';
import type { Evaluate } from './expression-columns.ts';
import type { Compile, TypeOf } from './expression-context.ts';

export function bindSubstring<Input>(
  expression: Extract<Expr, { type: 'substring' }>,
  compile: Compile<Input>,
  typeOf: TypeOf,
  isFloat: (expression: Expr) => boolean,
): Evaluate<Input> {
  const valueType = typeOf(expression.value);
  if (!['string', 'double', 'unknown'].includes(valueType)) {
    throw invalidArgument('SUBSTRING expects a string');
  }
  const read = compile(expression.value);
  const start = expression.from ? compile(expression.from) : () => 1;
  const length = expression.for ? compile(expression.for) : undefined;
  return (row) => {
    const value = read(row);
    const from = start(row);
    const count = length ? length(row) : undefined;
    if (value === null || from === null || count === null) {
      return null;
    }
    let input: string;
    if (typeof value === 'string') {
      input = value;
    } else if (
      typeof value === 'number' && typeOf(expression.value) === 'double'
    ) {
      input = isFloat(expression.value)
        ? sparkFloatString(value)
        : sparkDoubleString(value);
    } else {
      input = sqlString(value);
    }
    const characters = Array.from(input);
    const position = Math.trunc(sqlNumber(from));
    const offset = position < 0 ? characters.length + position
      : Math.max(0, position - 1);
    const first = Math.max(0, offset);
    const end = count === undefined ? undefined
      : Math.max(first, offset + Math.trunc(sqlNumber(count)));
    return characters.slice(first, end).join('');
  };
}
