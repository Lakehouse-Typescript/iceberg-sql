import type { Expr, SelectFromStatement } from '../../parser/ast.ts';
import type { SubqueryExpression } from '../../expression/expression.ts';
import type { ReadCount, Relation } from '../../query-plan/plan.ts';
import type { SqlColumnBatch } from '../../table-source/source.ts';
import type { SqlRow } from '../../values/values.ts';
import { measureColumnBatches, profiled } from '../../runtime/profile.ts';
import { estimateSqlFilterRows } from '../../query-plan/filter-estimate.ts';
import { lowerDirectProjection } from './select-projection.ts';
import type { SelectInput, PreparedSelect } from './select-planner.ts';
import { prepareSelect, selectStages } from './select-planner.ts';
import { selectRuntime } from './select-runtime.ts';
import { estimatePageRows } from './select-shaping.ts';

function projectedColumnBatches(
  source: Relation,
  read: NonNullable<Relation['columnBatches']>,
  projections: PreparedSelect['projections'],
  projectStep: NonNullable<ReturnType<typeof selectStages>['projectStep']>,
) {
  const readBatches = read.bind(source);
  return (
    signal?: AbortSignal,
  ): AsyncIterable<SqlColumnBatch, unknown, unknown> => {
    async function* project(): AsyncGenerator<SqlColumnBatch, void, unknown> {
      for await (const { rowCount, vectors } of readBatches(signal)) {
        const cache: (SqlRow | undefined)[] = new Array(rowCount);
        const at = (index: number) => {
          let values = cache[index];
          if (!values) {
            const row = vectors.map((vector) => vector.get(index));
            values = projections.map(({ evaluate }) => evaluate(row));
            cache[index] = values;
          }
          return values;
        };
        yield {
          rowCount,
          vectors: projections.map((_, slot) => ({
            get: (index) => at(index)[slot] ?? null,
          })),
        };
      }
    }
    return measureColumnBatches(projectStep, project(), signal);
  };
}

export { expandColumns, selectedName, queryBound } from './select-shaping.ts';
export type { SelectInput } from './select-planner.ts';

function countSource({ countRows, residual, source }: SelectInput) {
  return countRows ?? (!residual.length ? source.countRows : undefined);
}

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
  maxStringLength: number,
): Relation {
  const { source, residual, wholeWherePushed } = input;
  const selection = prepareSelect(
    statement,
    source,
    residual,
    parameters,
    subqueries,
    maxStringLength,
  );
  const quickCount = countOnly(selection, countSource(input));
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
        maxStringLength,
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
  const relation = selectRuntime(
    selection,
    stages,
    estimatedRows,
    includeEmptyAggregate,
  );
  const readColumnBatches = source.columnBatches;
  if (
    readColumnBatches &&
    !aggregation &&
    !windows &&
    !distinct &&
    !order.length &&
    limit === Infinity &&
    offset === 0 &&
    !residual.length &&
    !subqueries.size
  ) {
    const columnBatches = projectedColumnBatches(
      source,
      readColumnBatches,
      projections,
      stages.projectStep,
    );
    return { ...relation, columnBatches };
  }
  return relation;
}
