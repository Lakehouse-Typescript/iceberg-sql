import type { Expr, ExprCall } from '../../parser/ast.ts';
import {
  columnAccess, compileColumnExpression,
} from '../../expression/expression.ts';
import type { ExpressionContext } from '../../expression/expression.ts';
import { batchesFor } from '../../query-plan/plan.ts';
import type {
  CountedRow, PlanStep, Relation, RowBatch,
} from '../../query-plan/plan.ts';
import { hashKey, rowKey } from '../../values/values.ts';
import type { HashKey, SqlRow } from '../../values/values.ts';
import { measureColumnBatches, measureRows } from '../../runtime/profile.ts';
import type {
  ColumnGroup,
  GroupedRowCounts,
  OrderedColumnGroups,
} from '../aggregate/column-aggregate.ts';
import type {
  GroupedRowCountInput,
  OrderedColumnInput,
} from '../aggregate/column-partition.ts';
import type { ColumnBatch } from '../../table-source/source.ts';
import { requireValue } from '../../shared/require-value.ts';
import {
  bindWhere, filterColumnBatches, filteredBatches,
} from './select-stream.ts';
import type { SqlRows } from './select-stream.ts';
import type { PreparedSelect, SelectStages } from './select-planner.ts';
import { workingMemory } from '../../runtime/working-memory.ts';

function factorizedJoinSlots(selection: PreparedSelect) {
  const {
    source,
    residual,
    grouping,
    calls,
    context,
    statement,
    windows,
    distinct,
    subqueries,
  } = selection;
  if (
    (!source.factorizedAggregateGroups && !source.factorizedAggregateRows) ||
    residual.length ||
    grouping.sets ||
    statement.having ||
    windows ||
    distinct ||
    subqueries.size
  ) {
    return;
  }
  const unique = new Map(calls.map((call) => [JSON.stringify(call), call]));
  const aggregates = [...unique.values()];
  if (aggregates.length !== 2) {
    return;
  }
  const rowCount = aggregates.find(
    ({ function: fn, args, filter, distinct: mode }) =>
      fn.name === 'count' &&
      !filter &&
      !mode &&
      args.length === 1 &&
      args[0]?.type === 'ref' &&
      args[0].name === '*',
  );
  const distinctCount = aggregates.find(
    ({ function: fn, args, filter, distinct: mode }) =>
      fn.name === 'count' &&
      !filter &&
      mode === 'distinct' &&
      args.length === 1 &&
      args[0]?.type === 'ref' &&
      args[0].name !== '*',
  );
  const entity = distinctCount?.args[0];
  if (!rowCount || entity?.type !== 'ref') {
    return;
  }
  const groupSlots: number[] = [];
  for (const key of grouping.keys) {
    if (key.type !== 'ref') {
      return;
    }
    const access = columnAccess(context.columns, key);
    if (access.path.length) {
      return;
    }
    groupSlots.push(access.index);
  }
  const entityAccess = columnAccess(context.columns, entity);
  if (entityAccess.path.length) {
    return;
  }
  return {
    groupingSlots: groupSlots,
    distinctSlot: entityAccess.index,
  };
}

const columnPartition = import.meta.url?.startsWith('file:')
  ? new URL(
      import.meta.url.endsWith('.ts')
        ? '../aggregate/column-partition.ts'
        : '../aggregate/column-partition.js',
      import.meta.url,
    )
  : undefined;
export function leftJoinCountSlots(
  calls: readonly ExprCall[],
  keys: readonly Expr[],
  context: ExpressionContext,
  leftWidth: number,
) {
  const outputs: ('rows' | 'matches')[] = [];
  const seen = new Set<string>();
  let column: number | undefined;
  for (const call of calls) {
    const [argument] = call.args;
    if (
      call.function.name !== 'count' ||
      call.filter ||
      call.distinct ||
      call.args.length !== 1 ||
      argument?.type !== 'ref'
    ) {
      return;
    }
    const signature = JSON.stringify(call);
    if (seen.has(signature)) {
      continue;
    }
    seen.add(signature);
    if (argument.name === '*') {
      if (argument.table) {
        return;
      }
      outputs.push('rows');
    } else {
      const { path, index } = columnAccess(context.columns, argument);
      if (
        path.length ||
        index < leftWidth ||
        (column !== undefined && column !== index)
      ) {
        return;
      }
      column = index;
      outputs.push('matches');
    }
  }
  if (
    column === undefined ||
    (outputs.includes('rows') &&
      (context.columns[column]?.joinInputNullable ??
        context.columns[column]?.nullable) !== false)
  ) {
    return;
  }
  const groupSlots: number[] = [];
  for (const key of keys) {
    if (key.type !== 'ref') {
      return;
    }
    const { path, index } = columnAccess(context.columns, key);
    if (path.length || index >= leftWidth) {
      return;
    }
    groupSlots.push(index);
  }
  return { column, outputs, groupSlots };
}

async function* mergeJoinedCounts(
  input: AsyncIterable<
    RowBatch<CountedRow>,
    unknown,
    unknown
  >,
  keys: readonly number[],
  width: number,
  outputs: readonly ('rows' | 'matches')[],
  signal?: AbortSignal,
) {
  const groups = new Map<
    HashKey,
    { row: SqlRow; matches: bigint; rows: bigint }
  >();
  const empty = Array.from({ length: width }, () => null);
  const countRows = outputs.includes('rows');
  if (!keys.length) {
    groups.set('', { row: empty, matches: 0n, rows: 0n });
  }
  for await (const batch of input) {
    for await (const { row, count } of batch) {
      signal?.throwIfAborted();
      let key: HashKey = '';
      const [only] = keys;
      if (keys.length === 1 && only !== undefined) {
        key = hashKey(row[only] ?? null);
      } else if (keys.length) {
        key = rowKey(keys.map((slot) => row[slot] ?? null));
      }
      const group = groups.get(key);
      const rows = countRows ? count || 1n : 0n;
      if (group) {
        group.matches += count;
        group.rows += rows;
      } else {
        groups.set(key, { row, matches: count, rows });
      }
    }
  }
  for (const group of groups.values()) {
    signal?.throwIfAborted();
    yield [
      ...group.row,
      ...empty.slice(group.row.length),
      ...outputs.map((output) => group[output]),
    ];
  }
}

export function aggregateExecutor(
  selection: PreparedSelect,
  stages: SelectStages,
) {
  const {
    statement,
    source,
    sourceColumns,
    aggregation,
    grouping,
    calls,
    context,
    predicate,
    residual,
  } = selection;
  const { aggregateStep, filterStep } = stages;
  if (!aggregation || !aggregateStep) {
    return;
  }
  const factorized = factorizedJoinSlots(selection);
  const { executeColumns: columns, executeVectorColumns: vectorColumns } =
    aggregation;
  const columnPredicate =
    columns || vectorColumns
      ? bindWhere(residual, (term) => compileColumnExpression(term, context))
      : undefined;
  const aggregateBatches = (signal?: AbortSignal) => {
    const read = requireValue(sourceColumns, 'Expected column batches');
    let batches = read(signal);
    if (columnPredicate) {
      batches = filterColumnBatches(batches, columnPredicate, signal);
    }
    return measureColumnBatches(filterStep, batches, signal);
  };
  const leftJoinCounts = source.leftJoinCounts;
  const joinCountSlots =
    leftJoinCounts && !statement.where && !grouping.sets
      ? leftJoinCountSlots(
          calls,
          grouping.keys,
          context,
          leftJoinCounts.leftWidth,
        )
      : undefined;
  return (input: SqlRows, signal?: AbortSignal): SqlRows => {
    let output: SqlRows;
    const budgeted = workingMemory(signal) !== undefined;
    const weighted =
      !budgeted &&
      factorized &&
      source.factorizedAggregateRows?.(
        factorized.groupingSlots,
        factorized.distinctSlot,
        signal,
      );
    const factorizedGroups =
      !budgeted &&
      factorized &&
      source.factorizedAggregateGroups?.(
        factorized.groupingSlots,
        factorized.distinctSlot,
        signal,
      );
    if (factorizedGroups) {
      output = aggregation.executeFactorized(factorizedGroups, signal);
    } else if (weighted) {
      output = aggregation.executeWeighted(
        filterStep ? measureRows(filterStep, weighted, signal) : weighted,
        source.columns.length,
        signal,
      );
    } else if (columns && !budgeted) {
      output = executeColumnAggregation(
        columns,
        source,
        aggregateBatches,
        statement.having,
        !columnPredicate,
        signal,
        filterStep,
      );
    } else if (vectorColumns && !budgeted) {
      output = vectorColumns(aggregateBatches(signal), signal);
    } else if (leftJoinCounts && joinCountSlots && !budgeted) {
      const { column, groupSlots, outputs } = joinCountSlots;
      output = (async function* () {
        const counts = await leftJoinCounts.count(column, signal);
        if (counts) {
          yield* mergeJoinedCounts(
            counts,
            groupSlots,
            source.columns.length,
            outputs,
            signal,
          );
        } else {
          yield* aggregation.execute(
            input,
            signal,
            batchesFor(source, signal),
          );
        }
      })();
    } else {
      const batches = filteredBatches(
        source,
        predicate,
        !grouping.sets,
        signal,
        filterStep,
      );
      output = aggregation.execute(input, signal, batches);
    }
    return measureRows(aggregateStep, output, signal);
  };
}

type ColumnExecution = NonNullable<
  NonNullable<PreparedSelect['aggregation']>['executeColumns']
>;

async function* executeColumnAggregation(
  columns: ColumnExecution,
  source: Relation,
  batches: (
    signal?: AbortSignal,
  ) => AsyncIterable<ColumnBatch, unknown, unknown>,
  having: Expr | undefined,
  parallel: boolean,
  signal?: AbortSignal,
  filterStep?: PlanStep,
): AsyncGenerator<SqlRow, void, unknown> {
  const run = source.runColumnPartitions?.bind(source);
  if (parallel && run && columnPartition) {
    const rows = await partitionAggregation(
      columns,
      run,
      columnPartition,
      having,
      signal,
      filterStep && [filterStep],
    );
    if (rows) {
      yield* rows;
      return;
    }
  }
  yield* columns.execute(batches(signal), signal);
}

async function partitionAggregation(
  columns: ColumnExecution,
  run: NonNullable<Relation['runColumnPartitions']>,
  program: URL,
  having: Expr | undefined,
  signal?: AbortSignal,
  profileSteps?: readonly PlanStep[],
): Promise<
  | AsyncIterable<SqlRow, unknown, unknown>
  | Iterable<SqlRow, unknown, unknown>
  | undefined
> {
  if (columns.groupedCounts) {
    const job: GroupedRowCountInput = {
      aggregation: columns.input,
      groupCounts: true,
    };
    const parts = await run<GroupedRowCounts | undefined>(
      program,
      job,
      signal,
      profileSteps,
    );
    if (parts?.every((part) => part !== undefined)) {
      return columns.groupedCounts.merge(parts, signal);
    }
  } else if (columns.parallel) {
    const parts = await run<ColumnGroup[] | undefined>(
      program,
      columns.input,
      signal,
      profileSteps,
    );
    if (parts?.every((part) => part !== undefined)) {
      return columns.merge(parts, signal);
    }
  } else if (columns.ordered && having) {
    const job: OrderedColumnInput = { aggregation: columns.input, having };
    const parts = await run<OrderedColumnGroups | undefined>(
      program,
      job,
      signal,
      profileSteps,
    );
    if (parts?.every((part) => part !== undefined)) {
      return columns.ordered.merge(parts, signal);
    }
  }
}
