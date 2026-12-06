import { invalidArgument } from '../shared/errors.ts';
import type { Expr } from '../parser/ast.ts';
import { sqlNumber } from '../values/values.ts';
import { sparkTextValue } from './spark-text.ts';
import { sliceCodePoints } from './string-code-points.ts';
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
    const float = typeof value === 'number' && valueType === 'double'
      ? isFloat(expression.value)
      : false;
    const input = sparkTextValue(value, valueType, float);
    const position = Math.trunc(sqlNumber(from));
    const substringLength = count === undefined
      ? undefined
      : Math.trunc(sqlNumber(count));
    return sliceCodePoints(input, position, substringLength);
  };
}
