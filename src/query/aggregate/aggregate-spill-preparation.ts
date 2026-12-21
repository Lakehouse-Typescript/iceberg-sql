import type { ExprCall } from '../../parser/ast.ts';
import type { ExpressionContext } from '../../expression/expression.ts';
import type { SqlRow } from '../../values/values.ts';
import type { GroupingPlan } from './grouping.ts';
import type { SpillPreparation } from './aggregate-groups.ts';
import {
  hasSubqueryExpression,
  prepareAggregateCallSubqueries,
  prepareSubqueriesInExpressions,
} from '../subquery/subquery-evaluate.ts';

export function prepareSpillExpressions(
  grouping: GroupingPlan,
  calls: readonly ExprCall[],
  context: ExpressionContext,
): SpillPreparation {
  return {
    ...(grouping.keys.some((key) => hasSubqueryExpression(key, context)) && {
      keys: (row: SqlRow) =>
        prepareSubqueriesInExpressions(grouping.keys, row, context),
    }),
    ...(calls.some((call) => hasSubqueryExpression(call, context)) && {
      async aggregates(row: SqlRow) {
        for (const call of calls) {
          await prepareAggregateCallSubqueries(call, row, context);
        }
      },
    }),
  };
}
