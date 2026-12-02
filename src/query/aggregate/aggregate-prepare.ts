import type { ExprCall } from '../../parser/ast.ts';
import { rowCoefficient } from './column-aggregate-coefficient.ts';
import type { RowCoefficient } from './column-aggregate-coefficient.ts';
import type { ExpressionContext } from '../../expression/expression.ts';
import { requireValue } from '../../shared/require-value.ts';
import { specification } from './aggregate-specification.ts';

export function prepareAggregateSpecifications(
  calls: readonly ExprCall[],
  context: ExpressionContext,
  aggregateContext: ExpressionContext,
  bindVectors: boolean,
) {
  const decimalCoefficients = new Map<ExprCall, RowCoefficient>();
  for (const call of calls) {
    if (
      call.function.name !== 'sum' ||
      call.distinct ||
      call.filter
    ) {
      continue;
    }
    const [argument] = call.args;
    if (!argument || argument.type !== 'binary') {
      continue;
    }
    const coefficient = rowCoefficient(argument, context);
    if (coefficient) {
      decimalCoefficients.set(call, coefficient);
    }
  }
  const computed = new Map(context.computed);
  const signatures = new Map<string, number>();
  const specs: ReturnType<typeof specification>[] = [];
  const uniqueCalls: ExprCall[] = [];
  for (const call of calls) {
    const signature = JSON.stringify(call);
    let index = signatures.get(signature);
    if (index === undefined) {
      index = specs.length;
      signatures.set(signature, index);
      specs.push(
        specification(
          call,
          aggregateContext,
          bindVectors,
          decimalCoefficients.get(call),
        ),
      );
      uniqueCalls.push(call);
    }
    const slot = context.columns.length + index;
    computed.set(call, (row) =>
      requireValue(row[slot], 'Missing aggregate output'),
    );
  }
  return { computed, specs, uniqueCalls };
}
