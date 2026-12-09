import {
  decimalExpressionType, expressionKey, expressionType,
} from '../../expression/expression.ts';
import { maximumDecimalPrecision } from '../../values/constants.ts';
import type {
  ExpressionContext, ScopeColumn,
} from '../../expression/expression.ts';
import type { SqlColumnBatch } from '../../table-source/source.ts';
import type { Expr, ExprCall } from '../../parser/ast.ts';
import {
  decimal,
  power10,
  rowKey,
} from '../../values/values.ts';
import { finishDecimalAggregate } from '../../values/values-arithmetic.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';
import { decimalAggregateType } from '../../values/decimal-type.ts';
import { coefficient } from './column-aggregate-coefficient.ts';
import {
  estimatedDistinct,
  groupingColumnSlots,
  groupColumnBatches,
} from './column-groups.ts';
import type { ColumnGroup } from './column-groups.ts';
import {
  prepareGroupedCounts,
  prepareOrderedGroups,
} from './column-aggregate-partitions.ts';
import { requireValue } from '../../shared/require-value.ts';
import { workingMemory } from '../../runtime/working-memory.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import {
  maxCompactGroupColumns,
  maxCompactGroupKeyColumns,
  maxParallelAggregationEstimate,
} from './aggregate-policy.ts';
import {
  groupCount,
  groupOperations,
  smallAmount,
} from './column-aggregate-operations.ts';
import type { ColumnAggregateTotal } from './column-aggregate-operations.ts';

export { compileDecimalColumn } from './column-aggregate-coefficient.ts';
export { groupingColumnSlots, groupColumnBatches } from './column-groups.ts';
export type { ColumnGroup } from './column-groups.ts';
export type {
  GroupedRowCounts,
  OrderedColumnGroups,
} from './column-aggregate-partitions.ts';

type ColumnGroupAccumulator = (
  input: AsyncIterable<SqlColumnBatch, unknown, unknown>,
  signal?: AbortSignal,
  maximumGroups?: number,
  memory?: MemoryReservation,
) => Promise<ColumnGroup[] | undefined>;

export interface ColumnAggregateInput {
  readonly keys: readonly Expr[];
  readonly calls: readonly ExprCall[];
  readonly columns: readonly ScopeColumn[];
  readonly parameters: SqlRow;
}

function prepareTotals(
  calls: readonly ExprCall[],
  context: ExpressionContext,
) {
  const totalByKey = new Map<string, number>();
  const totals: ColumnAggregateTotal[] = [];
  const output: ((group: ColumnGroup) => SqlValue)[] = [];
  let countRows = false;
  for (const call of calls) {
    const { name } = call.function;
    const [argument] = call.args;
    if (
      !argument ||
      call.args.length !== 1 ||
      call.filter ||
      call.distinct ||
      call.ignoreNulls !== undefined
    ) {
      return;
    }
    if (
      name === 'count' &&
      argument.type === 'ref' &&
      argument.name === '*'
    ) {
      countRows = true;
      output.push((group) => BigInt(group.rows));
      continue;
    }
    if (
      (name !== 'sum' && name !== 'avg') ||
      expressionType(argument, context) !== 'decimal'
    ) {
      return;
    }
    const key = expressionKey(argument, context.columns);
    let slot = totalByKey.get(key);
    if (slot === undefined) {
      const read = coefficient(argument, context);
      if (!read) {
        return;
      }
      slot = totals.length;
      totals.push({ ...read, count: false });
      totalByKey.set(key, slot);
    }
    const index = slot;
    const total = requireValue(
      totals[index],
      'Missing decimal aggregate total',
    );
    const inputType = decimalExpressionType(argument, context);
    const mean = name === 'avg';
    if (!mean) {
      total.sumType = decimalAggregateType(
        'sum', inputType ?? {
          precision: maximumDecimalPrecision,
          scale: total.scale,
        },
      );
      total.sumLimit = power10(total.sumType.precision);
      total.sumNumberLimit = Number(total.sumLimit);
      total.fastNumberSum =
        total.sumNumberLimit > Number.MAX_SAFE_INTEGER;
    }
    if (mean) {
      total.count = true;
    }
    output.push((group) => {
      const value = requireValue(
        group.totals[index],
        'Missing decimal aggregate value',
      );
      if (value === null) {
        return null;
      }
      const sum = decimal(
        value + BigInt(smallAmount(group, index)),
        total.scale,
      );
      return finishDecimalAggregate(
        name, sum, mean ? groupCount(group, index) : 0n, inputType,
      );
    });
  }
  return { totals, output, countRows };
}

async function* executeColumnGroups(
  accumulate: ColumnGroupAccumulator,
  finish: (
    groups: Iterable<ColumnGroup, unknown, unknown>,
  ) => Generator<SqlRow, void, unknown>,
  input: AsyncIterable<SqlColumnBatch, unknown, unknown>,
  signal?: AbortSignal,
): AsyncGenerator<SqlRow, void, unknown> {
  const memory = workingMemory(signal)?.reserve('Aggregate');
  try {
    const groups = await accumulate(input, signal, Infinity, memory);
    yield* finish(
      requireValue(groups, 'Column aggregate grouping did not complete'),
    );
  } finally {
    memory?.release();
  }
}

export function prepareColumnAggregation(
  keys: readonly Expr[],
  calls: readonly ExprCall[],
  context: ExpressionContext,
) {
  const indices = groupingColumnSlots(keys, context);
  if (!indices) {
    return;
  }
  const totals = prepareTotals(calls, context);
  if (
    !totals ||
    (!totals.totals.length && (!totals.countRows || !indices.length))
  ) {
    return;
  }
  const {
    create,
    add,
    bindBatch,
    bindUngroupedBatch,
    addBatchRows,
    finish,
    finishGroup,
    mergeGroup,
  } = groupOperations(totals, indices.length !== 0);
  const accumulate = groupColumnBatches(
    indices,
    context.columns,
    create,
    add,
    addBatchRows,
    bindBatch,
    bindUngroupedBatch,
  );
  const merge = function* (
    parts: readonly (readonly ColumnGroup[])[],
    signal?: AbortSignal,
    memory?: MemoryReservation,
  ): Generator<SqlRow, void, unknown> {
    const groups = new Map<string, ColumnGroup>();
    memory?.adjust(memoryEstimateBytes.container);
    for (const part of parts) {
      for (const group of part) {
        signal?.throwIfAborted();
        const key = rowKey(
          indices.map((index) =>
            requireValue(group.example[index], 'Missing projected group key'),
          ),
        );
        const existing = groups.get(key);
        if (existing) {
          mergeGroup(existing, group);
        } else {
          memory?.value(key, memoryEstimateBytes.hashEntryKey);
          memory?.adjust(memoryEstimateBytes.hashEntryValue);
          groups.set(key, group);
        }
      }
    }
    if (!indices.length && !groups.size) {
      yield finishGroup(create(context.columns.map(() => null)));
      return;
    }
    yield* finish(groups.values());
  };
  const estimate = indices.reduce((total, index) => {
    const column = requireValue(
      context.columns[index],
      'Missing group column',
    );
    return total * estimatedDistinct(column);
  }, 1);
  const compactCounts =
    !totals.totals.length &&
    indices.length <= maxCompactGroupKeyColumns &&
    context.columns.length <= maxCompactGroupColumns;
  const groupedCounts = compactCounts
    ? prepareGroupedCounts(
        indices,
        context.columns,
        accumulate,
        create,
        finish,
      )
    : undefined;
  const input: ColumnAggregateInput = {
    keys,
    calls,
    columns: context.columns,
    parameters: context.parameters,
  };
  const [slot] = indices;
  const type = slot === undefined ? undefined : context.columns[slot]?.type;
  const ordered =
    indices.length === 1 &&
    slot !== undefined &&
    (type === 'integer' || type === 'bigint')
      ? prepareOrderedGroups(slot, create, finishGroup, add, mergeGroup)
      : undefined;
  return {
    input,
    accumulate,
    merge,
    groupedCounts,
    ordered,
    parallel: estimate <= maxParallelAggregationEstimate,
    execute(
      input: AsyncIterable<SqlColumnBatch, unknown, unknown>,
      signal?: AbortSignal,
    ) {
      return executeColumnGroups(accumulate, finish, input, signal);
    },
  };
}
