import { PartitionExpressionFallback } from 'spark-typescript/execution';
import {
  maxParallelAggregationEstimate,
} from '../aggregate/aggregate-policy.ts';
import { partitionExecutor } from './partition-aggregate.ts';
import type { Expr, ExprCall } from '../../parser/ast.ts';
import {
  columnAccess, compileColumnExpression, decimalExpressionType,
} from '../../expression/expression.ts';
import type {
  ColumnCursor, ExpressionContext,
} from '../../expression/expression.ts';
import { batchesFor } from '../../query-plan/plan.ts';
import type {
  CountedRow, PlanStep, Relation, RowBatch,
} from '../../query-plan/plan.ts';
import { hashKey, rowKey, truth } from '../../values/values.ts';
import { decimalAggregateType } from '../../values/decimal-type.ts';
import type { HashKey, SqlRow } from '../../values/values.ts';
import {
  measureColumnBatches, measureRows, scanTelemetry,
} from '../../runtime/profile.ts';
import type {
  ColumnGroup,
  GroupedRowCounts,
  OrderedColumnGroups,
} from '../aggregate/column-aggregate.ts';
import type {
  GroupedRowCountInput,
  OrderedColumnInput,
} from '../aggregate/column-partition.ts';
import type { SqlColumnBatch } from '../../table-source/source.ts';
import { requireValue } from '../../shared/require-value.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import { hasSubqueryExpression } from '../subquery/subquery-evaluate.ts';
import {
  bindWhere, filterColumnBatches, filteredBatches,
} from './select-stream.ts';
import type { SqlRows } from './select-stream.ts';
import type { PreparedSelect, SelectStages } from './select-planner.ts';
import {
  automaticAggregateSpill, automaticJoinSpill, workingMemory,
} from '../../runtime/working-memory.ts';
import { SqlLimitError } from '../../runtime/limits.ts';
import { FactorizedJoinFallback } from '../join/join-factorized-aggregate.ts';
import {
  reserveColumnGroup,
  reserveGroupedCountPart,
  reserveOrderedColumnPart,
} from './select-aggregate-memory.ts';

function numericAggregateSlot(selection: PreparedSelect) {
  const {
    source, statement, grouping, calls, context, windows, distinct, residual,
  } = selection;
  if (
    !source.numericJoinTotals || statement.where || statement.having ||
    grouping.sets || windows || distinct || residual.length
  ) {return;}
  const aggregates =
    [...new Map(calls.map(call => [JSON.stringify(call), call])).values()];
  if (aggregates.length < 1 || aggregates.length > 2) {return;}
  const count = aggregates.find(call => call.function.name === 'count' &&
    !call.filter && !call.distinct && call.args.length === 1 &&
    call.args[0]?.type === 'ref' &&
      call.args[0].name === '*' && !call.args[0].table);
  const sum = aggregates.find(call => call.function.name === 'sum' &&
    !call.filter && !call.distinct && call.args.length === 1 &&
    call.args[0]?.type === 'ref' && call.args[0].name !== '*');
  const argument = sum?.args[0];
  if (aggregates.length !== (count ? 2 : 1) || argument?.type !== 'ref') {
    return;
  }
  const { index, path } = columnAccess(context.columns, argument);
  if (path.length) {return;}
  const type = context.columns[index]?.type;
  if (type === 'integer' ||
    type === 'bigint') {return { slot: index, decimal: undefined };}
  if (type !== 'decimal') {return;}
  const input = decimalExpressionType(argument, context);
  if (!input) {return;}
  const result = decimalAggregateType('sum', input);
  return {
    slot: index,
    decimal: {
      scale: input.scale,
      maxAbsoluteSum: 10n ** BigInt(result.precision) - 1n,
    },
  };
}

function groupedCountJoinSlots(selection: PreparedSelect) {
  const {
    source, statement, grouping, calls, context, windows, distinct, residual,
  } = selection;
  if (
    !source.factorizedCountGroups || !grouping.keys.length || grouping.sets ||
    statement.where || statement.having ||
      windows || distinct || residual.length
  ) {return;}
  if (!calls.length || calls.some(call =>
    call.function.name !== 'count' || call.filter || call.distinct ||
    call.args.length !== 1 || call.args[0]?.type !== 'ref' ||
    call.args[0].name !== '*' || call.args[0].table
  )) {return;}
  const slots: number[] = [];
  for (const key of grouping.keys) {
    if (key.type !== 'ref') {return;}
    const access = columnAccess(context.columns, key);
    if (access.path.length) {return;}
    slots.push(access.index);
  }
  return slots;
}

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
  } = selection;
  if (
    (!source.factorizedAggregateGroups && !source.factorizedAggregateRows) ||
    residual.length ||
    grouping.sets ||
    statement.having ||
    windows ||
    distinct ||
    grouping.keys.some((expression) =>
      hasSubqueryExpression(expression, context),
    ) ||
    calls.some((call) => hasSubqueryExpression(call, context))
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
        : './column-partition.js',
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
  const memory = workingMemory(signal)?.reserve('Aggregate');
  const groups = new Map<
    HashKey,
    { row: SqlRow; matches: bigint; rows: bigint }
  >();
  const empty = Array.from({ length: width }, () => null);
  const countRows = outputs.includes('rows');
  try {
    if (!keys.length) {
      groups.set('', { row: empty, matches: 0n, rows: 0n });
      memory?.row(
        empty,
        memoryEstimateBytes.aggregateGroupRow +
          2 * memoryEstimateBytes.aggregateState,
      );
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
          memory?.value(key, memoryEstimateBytes.hashEntryKey);
          memory?.row(
            row,
            memoryEstimateBytes.aggregateGroupRow +
              2 * memoryEstimateBytes.aggregateState,
          );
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
  } finally {
    memory?.release();
  }
}

export function aggregateExecutor(
  selection: PreparedSelect,
  stages: SelectStages,
) {
  const {
    statement, source, sourceColumns, aggregation, grouping, calls,
    context, predicate, residual, subqueries,
  } = selection;
  const { aggregateStep, filterStep } = stages;
  if (!aggregation || !aggregateStep) {
    return;
  }
  const partition = partitionExecutor(selection);
  const factorized = factorizedJoinSlots(selection);
  const countGroupSlots = groupedCountJoinSlots(selection);
  const numericSlot = !grouping.keys.length
    ? numericAggregateSlot(selection) : undefined;
  const groupedNumeric = grouping.keys.length && source.factorizedNumericGroups
    ? numericAggregateSlot(selection) : undefined;
  const numericGroupSlots: number[] = [];
  if (groupedNumeric) {
    for (const key of grouping.keys) {
      if (key.type !== 'ref') { numericGroupSlots.length = 0; break; }
      const access = columnAccess(context.columns, key);
      if (access.path.length) { numericGroupSlots.length = 0; break; }
      numericGroupSlots.push(access.index);
    }
  }
  const { executeColumns: columns, executeVectorColumns: vectorColumns } =
    aggregation;
  const columnPredicate =
    columns || vectorColumns
      ? bindWhere(residual, (term) => compileColumnExpression(term, context))
      : undefined;
  const aggregateBatches = (signal?: AbortSignal, fused = false) => {
    const read = requireValue(sourceColumns, 'Expected column batches');
    let batches = read(signal);
    if (columnPredicate && !fused) {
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
  return (
    input: SqlRows,
    signal?: AbortSignal,
    inputBatches?: AsyncIterable<RowBatch, unknown, unknown>,
  ): SqlRows => {
    // Keep the separate filter operator when collecting execution profiles.
    const keep = grouping.keys.length && columnPredicate &&
      (!filterStep || !scanTelemetry(filterStep, signal))
      ? (cursor: ColumnCursor) => truth(columnPredicate(cursor)) === true
      : undefined;
    const reduced = partition?.(signal);
    if (reduced) {
      const withFallback = (async function* () {
        try {
          yield* reduced;
        } catch (error) {
          if (!(error instanceof PartitionExpressionFallback)) {throw error;}
          yield* aggregation.execute(input, signal, inputBatches);
        }
      })();
      return measureRows(aggregateStep, withFallback, signal);
    }
    let output: SqlRows;
    const { canAutoSpill } = aggregation;
    const autoSpill = canAutoSpill && automaticAggregateSpill(signal);
    const weighted = factorized && source.factorizedAggregateRows?.(
      factorized.groupingSlots,
      factorized.distinctSlot,
      signal,
    );
    const factorizedGroups = factorized && source.factorizedAggregateGroups?.(
      factorized.groupingSlots,
      factorized.distinctSlot,
      signal,
    );
    const numericGroups = groupedNumeric &&
      numericGroupSlots.length === grouping.keys.length
      ? source.factorizedNumericGroups?.(
          numericGroupSlots, groupedNumeric.slot,
            groupedNumeric.decimal, signal,
        )
      : undefined;
    const countGroups = countGroupSlots &&
      source.factorizedCountGroups?.(countGroupSlots, signal);
    if (numericGroups && groupedNumeric) {
      output = (async function* () {
        try {
          yield* aggregation.executeNumericGroups(
            numericGroups, groupedNumeric.slot, signal,
          );
        } catch (error) {
          if (!(error instanceof FactorizedJoinFallback) &&
              !(automaticJoinSpill(signal) && error instanceof SqlLimitError &&
                error.limitName === 'maxWorkingMemoryBytes')) {throw error;}
          yield* aggregation.execute(input, signal, inputBatches);
        }
      })();
    } else if (countGroups) {
      output = (async function* () {
        try {
          yield* aggregation.executeFactorized(countGroups, signal);
        } catch (error) {
          if (!automaticJoinSpill(signal) ||
            !(error instanceof SqlLimitError) ||
              error.limitName !== 'maxWorkingMemoryBytes') {throw error;}
          yield* aggregation.execute(input, signal, inputBatches);
        }
      })();
    } else if (numericSlot !== undefined && source.numericJoinTotals) {
      const readTotals = source.numericJoinTotals;
      output = (async function* () {
        const totals = await readTotals(
          numericSlot.slot, signal, numericSlot.decimal,
        );
        if (totals) {
          yield* aggregation.executeJoinTotals(
            numericSlot.slot, totals, signal, numericSlot.decimal?.scale,
          );
        } else {
          yield* aggregation.execute(input, signal, inputBatches);
        }
      })();
    } else if (factorizedGroups) {
      output = aggregation.executeFactorized(factorizedGroups, signal);
    } else if (weighted) {
      output = aggregation.executeWeighted(
        filterStep ? measureRows(filterStep, weighted, signal) : weighted,
        source.columns.length,
        signal,
      );
    } else if (autoSpill &&
      aggregation.executeAutomaticColumns && sourceColumns) {
      output = aggregation.executeAutomaticColumns(input,
        aggregateBatches(signal, Boolean(keep)), signal, keep);
    } else if (columns && !autoSpill) {
      output = executeColumnAggregation(
        columns,
        source,
        aggregateBatches,
        statement.having,
        !columnPredicate,
        signal,
        filterStep,
      );
    } else if (vectorColumns && !autoSpill) {
      output = vectorColumns(aggregateBatches(signal, Boolean(keep)),
        signal, keep);
    } else if (leftJoinCounts && joinCountSlots && !autoSpill) {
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
      const batches = inputBatches ?? (subqueries.size
        ? undefined
        : filteredBatches(
          source,
          predicate,
          !grouping.sets,
          signal,
          filterStep,
        ));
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
  ) => AsyncIterable<SqlColumnBatch, unknown, unknown>,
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
      source.estimatedRows,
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
  estimatedRows?: number,
): Promise<
  | AsyncIterable<SqlRow, unknown, unknown>
  | Iterable<SqlRow, unknown, unknown>
  | undefined
> {
  const memory = workingMemory(signal)?.reserve('Aggregate');
  try {
    let rows:
      | AsyncIterable<SqlRow, unknown, unknown>
      | Iterable<SqlRow, unknown, unknown>
      | undefined;
    if (columns.groupedCounts) {
      const job: GroupedRowCountInput = {
        aggregation: columns.input,
        groupCounts: true,
      };
      const parts = await run<GroupedRowCounts | undefined>(
        program, job, signal, profileSteps,
      );
      if (parts?.every((part) => part !== undefined)) {
        parts.forEach((part) => reserveGroupedCountPart(part, memory));
        rows = columns.groupedCounts.merge(parts, signal, memory);
      }
    } else if (columns.parallel ||
        (estimatedRows !== undefined &&
          estimatedRows <= maxParallelAggregationEstimate)) {
      // Group cardinality cannot exceed input rows. Workers still enforce the
      // hard group cap if scan statistics underestimate the input.
      const parts = await run<ColumnGroup[] | undefined>(
        program, columns.input, signal, profileSteps,
      );
      if (parts?.every((part) => part !== undefined)) {
        parts.forEach((part) =>
          part.forEach((group) => reserveColumnGroup(group, memory)),
        );
        rows = columns.merge(parts, signal, memory);
      }
    } else if (columns.ordered && having) {
      const job: OrderedColumnInput = { aggregation: columns.input, having };
      const parts = await run<OrderedColumnGroups | undefined>(
        program, job, signal, profileSteps,
      );
      if (parts?.every((part) => part !== undefined)) {
        for (const part of parts) {
          reserveOrderedColumnPart(part, memory);
        }
        rows = columns.ordered.merge(parts, signal);
      }
    }
    if (rows) {
      return (async function* () {
        try {
          yield* rows;
        } finally {
          memory?.release();
        }
      })();
    }
  } catch (error) {
    memory?.release();
    throw error;
  }
  memory?.release();
}
