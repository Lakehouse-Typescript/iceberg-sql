import type { Expr, SelectFromStatement } from '../../parser/ast.ts';
import type { SubqueryExpression } from '../../expression/expression.ts';
import type { ReadCount, Relation } from '../../query-plan/plan.ts';
import type { SqlRow } from '../../values/values.ts';
import { profiled } from '../../runtime/profile.ts';
import { estimateSqlFilterRows } from '../../query-plan/filter-estimate.ts';
import { lowerDirectProjection } from './select-projection.ts';
import type { SelectInput, PreparedSelect } from './select-planner.ts';
import { prepareSelect, selectStages } from './select-planner.ts';
import { selectRuntime } from './select-runtime.ts';
import { estimatePageRows } from './select-shaping.ts';

export { expandColumns, selectedName, queryBound } from './select-shaping.ts';
export type { SelectInput } from './select-planner.ts';

function countOnly(
  selection: PreparedSelect,
  countRows: ReadCount | undefined,
): Relation | undefined {
  const {
    subqueries,
    grouping,
    having,
    order,
    distinct,
    calls,
    items,
    columns,
    limit,
    offset,
    source,
  } = selection;
  const [count] = calls;
  if (
    countRows &&
    !subqueries.size &&
    !grouping.keys.length &&
    !grouping.sets &&
    !having &&
    !order.length &&
    !distinct &&
    calls.length === 1 &&
    items.length === 1 &&
    items[0]?.expr === count &&
    count &&
    count.function.name === 'count' &&
    !count.filter &&
    !count.distinct &&
    count.args[0]?.type === 'ref' &&
    count.args[0].name === '*' &&
    !count.args[0].table
  ) {
    return profiled({
      columns,
      estimatedRows: limit && !offset ? 1 : 0,
      plan: { operator: 'CountRows', inputs: [source.plan] },
      async *rows(signal) {
        if (limit && !offset) {
          yield [await countRows(signal)];
        }
      },
    });
  }
}

export function selectRelation(
  statement: SelectFromStatement,
  input: SelectInput,
  parameters: SqlRow,
  subqueries: ReadonlyMap<Expr, SubqueryExpression>,
  includeEmptyAggregate: boolean,
): Relation {
  const { source, residual, wholeWherePushed, countRows } = input;
  const selection = prepareSelect(
    statement,
    source,
    residual,
    parameters,
    subqueries,
  );
  const quickCount = countOnly(selection, countRows);
  if (quickCount) {
    return quickCount;
  }
  const {
    predicate,
    aggregation,
    grouping,
    windows,
    distinct,
    order,
    limit,
    offset,
    columns,
    projections,
    sourceColumns,
  } = selection;
  let rows = source.estimatedRows;
  if (!aggregation) {
    rows = estimateSqlFilterRows(rows, source.columns, residual, parameters);
  } else if (!grouping.keys.length && !grouping.sets) {
    rows = 1;
  }
  const estimatedRows = estimatePageRows(rows, limit, offset);
  const slots = projections.map(({ slot }) => slot);
  if (
    !subqueries.size &&
    (source.projectSlots || sourceColumns) &&
    !aggregation &&
    !windows &&
    !distinct &&
    !order.length &&
    slots.every((slot): slot is number => slot !== undefined)
  ) {
    return lowerDirectProjection(
      {
        source,
        slots,
        columns,
        estimatedRows,
        residual,
        parameters,
        limit,
        offset,
        filterPlan: statement.where
          ? { detail: wholeWherePushed ? 'scan predicate' : undefined }
          : undefined,
      },
      predicate,
    );
  }
  const stages = selectStages(selection, input);
  return selectRuntime(
    selection,
    stages,
    estimatedRows,
    includeEmptyAggregate,
  );
}
