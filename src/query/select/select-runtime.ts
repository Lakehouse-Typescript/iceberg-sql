import type { Evaluate } from '../../expression/expression.ts';
import { flattenBatches } from '../../query-plan/plan.ts';
import type { Relation } from '../../query-plan/plan.ts';
import type { SqlRow } from '../../values/values.ts';
import { measureRows } from '../../runtime/profile.ts';
import {
  emptyLimitRows, filteredBatches, filteredRows, paginate, projectedBatches,
} from './select-stream.ts';
import type { SqlRows } from './select-stream.ts';
import type { PreparedSelect, SelectStages } from './select-planner.ts';
import { projectResult } from './select-sort.ts';
import { aggregateExecutor } from './select-aggregate.ts';

function directBatches(
  source: Relation,
  stages: SelectStages,
  project: (row: SqlRow) => SqlRow,
  predicate?: Evaluate,
) {
  const { aggregateStep, windowStep, distinctStep, sortStep, limitStep } =
    stages;
  const batches = source.batches;
  if (
    !batches ||
    aggregateStep ||
    windowStep ||
    distinctStep ||
    sortStep ||
    limitStep
  ) {
    return;
  }
  const { filterStep, projectStep } = stages;
  return projectedBatches(
    source, project, predicate, projectStep, filterStep,
  );
}

export function selectRuntime(
  selection: PreparedSelect,
  stages: SelectStages,
  estimatedRows: number | undefined,
  includeEmptyAggregate: boolean,
): Relation {
  const {
    source,
    columns,
    projections,
    predicate,
    aggregation,
    grouping,
    windows,
    distinct,
    items,
    windowOperations,
    maximumInputRank,
    limit,
    offset,
    having,
  } = selection;
  const {
    plan,
    aggregateStep,
    windowStep,
    sortStep,
    limitStep,
    filterStep,
    havingStep,
  } = stages;
  const project = (row: SqlRow) =>
    projections.map(({ evaluate }) => evaluate(row));
  const projectBatches = directBatches(source, stages, project, predicate);
  const aggregate = aggregateExecutor(selection, stages);
  const canSortBatches = sortStep && !aggregateStep && !windowStep &&
    !distinct && !(maximumInputRank && source.rowNumber) && source.batches;
  function rows(signal?: AbortSignal, maximumRank?: number): SqlRows {
    if (!limit) {
      return emptyLimitRows(limitStep, signal);
    }
    if (projectBatches) {
      return flattenBatches(projectBatches(signal), signal);
    }
    const sourceRows =
      maximumInputRank && source.rowNumber
        ? source.rowNumber.rows(maximumInputRank, signal)
        : source.rows(signal);
    let input = filteredRows(sourceRows, predicate, filterStep, signal);
    if (aggregate) {
      input = aggregate(input, signal);
    }
    if (havingStep && having) {
      input = filteredRows(input, having, havingStep, signal);
    }
    if (windowStep && windows) {
      const batches = filteredBatches(
        source,
        predicate,
        !aggregateStep,
        signal,
        filterStep,
      );
      const ranked =
        maximumRank && windows.bounded
          ? windows.bounded(maximumRank, input, signal, batches)
          : windows.execute(input, signal, batches);
      input = measureRows(windowStep, ranked, signal);
    }
    const sortBatches = canSortBatches
      ? () => filteredBatches(source, predicate, true, signal, filterStep)
      : undefined;
    const result = projectResult(
      input, project, selection, stages, signal, sortBatches,
    );
    return limitStep
      ? measureRows(limitStep, paginate(result, offset, limit), signal)
      : result;
  }
  const rankSlot =
    windows?.bounded &&
    !aggregation &&
    !sortStep &&
    !limitStep &&
    !distinct &&
    items.every(
      ({ expr }) => expr.type === 'ref' || expr === windowOperations[0],
    )
      ? items.findIndex(({ expr }) => expr === windowOperations[0])
      : -1;
  return {
    columns,
    estimatedRows,
    plan,
    ...(projectBatches && { batches: projectBatches }),
    ...(includeEmptyAggregate &&
      aggregation &&
      !grouping.sets && {
        emptyAggregate() {
          return project(aggregation.emptyRow());
        },
      }),
    rows: (signal) => rows(signal),
    ...(rankSlot >= 0 && {
      rowNumber: {
        slot: rankSlot,
        rows: (maximum, signal) => rows(signal, maximum),
      },
    }),
  };
}
