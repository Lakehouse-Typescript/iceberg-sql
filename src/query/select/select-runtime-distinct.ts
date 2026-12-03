import { columnAccess } from '../../expression/expression.ts';
import type { PreparedSelect } from './select-planner.ts';
import type { SqlRow } from '../../values/values.ts';
import { aggregateName } from '../aggregate/aggregate-functions.ts';
import { requireValue } from '../../shared/require-value.ts';

export function puffinDistinctAggregateRow(
  selection: PreparedSelect,
): SqlRow | undefined {
  const { aggregation, context, grouping, calls } = selection;
  if (
    !aggregation ||
    !context.useDistinctStatistics ||
    grouping.keys.length ||
    grouping.sets ||
    selection.windowOperations.length ||
    selection.havingExpression ||
    selection.subqueries.size ||
    !calls.length
  ) {
    return;
  }
  for (const call of calls) {
    const argument = requireValue(
      call.args[0], 'Missing approximate distinct argument',
    );
    if (
      aggregateName(call.function.name) !== 'approx_count_distinct' ||
      call.filter ||
      argument.type !== 'ref'
    ) {
      return;
    }
    const { column, path } = columnAccess(context.columns, argument);
    if (
      path.length ||
      column.distinctValues === undefined ||
      !Number.isFinite(column.distinctValues) ||
      column.distinctValues < 0
    ) {
      return;
    }
  }
  return aggregation.emptyRow();
}
