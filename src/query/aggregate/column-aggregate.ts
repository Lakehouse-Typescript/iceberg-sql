import {
  decimalExpressionType, expressionKey, expressionType,
} from '../../expression/expression.ts';
import { maximumDecimalPrecision } from '../../values/constants.ts';
import type {
  ExpressionContext, ScopeColumn,
} from '../../expression/expression.ts';
import type { ColumnBatch, ColumnVector } from '../../table-source/source.ts';
import type { Expr, ExprCall } from '../../parser/ast.ts';
import {
  decimal,
  decimalAtScale,
  power10,
  rowKey,
} from '../../values/values.ts';
import { finishDecimalAggregate } from '../../values/values-arithmetic.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';
import { decimalAggregateType } from '../../values/decimal-type.ts';
import type { DecimalType } from '../../values/decimal-type.ts';
import {
  coefficient,
  exactArithmetic,
} from './column-aggregate-coefficient.ts';
import type { Coefficient } from './column-aggregate-coefficient.ts';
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
import {
  maxCompactGroupColumns,
  maxCompactGroupKeyColumns,
  maxParallelAggregationEstimate,
} from './aggregate-policy.ts';

export { compileDecimalColumn } from './column-aggregate-coefficient.ts';
export { groupingColumnSlots, groupColumnBatches } from './column-groups.ts';
export type { ColumnGroup } from './column-groups.ts';
export type {
  GroupedRowCounts,
  OrderedColumnGroups,
} from './column-aggregate-partitions.ts';

interface Total extends Coefficient {
  count: boolean;
  sumType?: DecimalType;
  sumLimit?: bigint;
  sumNumberLimit?: number;
}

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
  const totals: Total[] = [];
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
    const total = requireValue(totals[index], 'Missing column aggregate');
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
    }
    if (mean) {
      total.count = true;
    }
    output.push((group) => {
      const value = requireValue(group.totals[index], 'Missing column total');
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

const addExact = exactArithmetic('+');

function smallAmount(group: ColumnGroup, index: number): number {
  return requireValue(group.small[index], 'Missing small decimal total');
}

function groupCount(group: ColumnGroup, index: number): bigint {
  return requireValue(group.counts[index], 'Missing column aggregate count');
}

function addAmount(
  group: ColumnGroup,
  index: number,
  value: number | bigint,
  total: Total,
) {
  if (total.sumType) {
    const previous = smallAmount(group, index);
    const bigPart = group.totals[index] ?? 0n;
    if (typeof value === 'bigint' || bigPart !== 0n) {
      const coefficient = bigPart + BigInt(previous) + BigInt(value);
      const limit = requireValue(total.sumLimit, 'Missing decimal sum limit');
      if (coefficient >= limit || coefficient <= -limit) {
        decimalAtScale(
          decimal(coefficient, total.scale),
          total.sumType.precision,
          total.sumType.scale,
        );
      }
    } else if (typeof value === 'number') {
      const next = previous + value;
      if (!Number.isSafeInteger(next)) {
        const coefficient = BigInt(previous) + BigInt(value);
        const limit = requireValue(total.sumLimit, 'Missing decimal sum limit');
        if (coefficient >= limit || coefficient <= -limit) {
          decimalAtScale(
            decimal(coefficient, total.scale),
            total.sumType.precision,
            total.sumType.scale,
          );
        }
      } else {
        const numberLimit = requireValue(
          total.sumNumberLimit,
          'Missing decimal sum limit',
        );
        if (
          numberLimit <= Number.MAX_SAFE_INTEGER &&
          (next >= numberLimit || next <= -numberLimit)
        ) {
          decimalAtScale(
            decimal(BigInt(next), total.scale),
            total.sumType.precision,
            total.sumType.scale,
          );
        }
      }
    }
  }
  if (typeof value === 'bigint') {
    group.totals[index] = (group.totals[index] ?? 0n) + value;
    return;
  }
  const previous = smallAmount(group, index);
  const next = previous + value;
  if (Number.isSafeInteger(next)) {
    group.small[index] = next;
    group.totals[index] ??= 0n;
  } else {
    group.totals[index] = (group.totals[index] ?? 0n) + BigInt(previous);
    group.small[index] = value;
  }
}

function groupOperations(
  { totals, output, countRows }: NonNullable<ReturnType<typeof prepareTotals>>,
  grouped: boolean,
) {
  const emptyTotals: (bigint | null)[] = [];
  const emptyCounts: bigint[] = [];
  const emptySmall = new Float64Array(0);
  const width = totals.length;
  const create = (example: SqlRow): ColumnGroup => ({
    example,
    totals: width ? new Array<bigint | null>(width).fill(null) : emptyTotals,
    small: width ? new Float64Array(width) : emptySmall,
    counts: width ? new Array<bigint>(width).fill(0n) : emptyCounts,
    rows: 0,
  });
  const finishGroup = (group: ColumnGroup): SqlRow => [
    ...group.example,
    ...output.map((read) => read(group)),
  ];
  const countPerRow = grouped && countRows;
  const addBatchRows = !grouped && countRows
    ? (group: ColumnGroup, rows: number) => {
        group.rows = addExact(group.rows, rows);
      }
    : undefined;
  const addTotals = (
    group: ColumnGroup,
    vectors: readonly ColumnVector[],
    row: number,
  ) => {
    if (countPerRow) {
      group.rows = addExact(group.rows, 1);
    }
    for (let index = 0; index < width; index++) {
      const total = requireValue(totals[index], 'Missing column total');
      const value = total.read(vectors, row);
      if (value === null) {
        continue;
      }
      addAmount(group, index, value, total);
      if (total.count) {
        group.counts[index] = groupCount(group, index) + 1n;
      }
    }
  };
  const add = width === 0
    ? (group: ColumnGroup) => {
        const rows = group.rows;
        group.rows = typeof rows === 'number' && rows < Number.MAX_SAFE_INTEGER
          ? rows + 1
          : BigInt(rows) + 1n;
      }
    : addTotals;
  const mergeGroup = (target: ColumnGroup, group: ColumnGroup) => {
    target.rows = addExact(target.rows, group.rows);
    for (const [index, amount] of group.totals.entries()) {
      if (amount !== null) {
        const total = requireValue(totals[index], 'Missing column total');
        const coefficient = BigInt(target.totals[index] ?? 0n) +
          BigInt(smallAmount(target, index)) +
          amount +
          BigInt(smallAmount(group, index));
        if (total.sumType) {
          decimalAtScale(
            decimal(coefficient, total.scale),
            total.sumType.precision,
            total.sumType.scale,
          );
        }
        target.totals[index] = coefficient;
        target.small[index] = 0;
      }
      target.counts[index] =
        groupCount(target, index) + groupCount(group, index);
    }
  };
  function* finish(
    groups: Iterable<ColumnGroup, unknown, unknown>,
  ): Generator<SqlRow, void, unknown> {
    for (const group of groups) {
      yield finishGroup(group);
    }
  }
  return { create, add, addBatchRows, mergeGroup, finish, finishGroup };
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
  const { create, add, addBatchRows, finish, finishGroup, mergeGroup } =
    groupOperations(totals, indices.length !== 0);
  const accumulate = groupColumnBatches(
    indices,
    context.columns,
    create,
    add,
    addBatchRows,
  );
  const merge = function* (
    parts: readonly (readonly ColumnGroup[])[],
    signal?: AbortSignal,
  ): Generator<SqlRow, void, unknown> {
    const groups = new Map<string, ColumnGroup>();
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
    async *execute(
      input: AsyncIterable<ColumnBatch, unknown, unknown>,
      signal?: AbortSignal,
    ) {
      yield* finish(
        requireValue(
          await accumulate(input, signal),
          'Missing accumulated column groups',
        ),
      );
    },
  };
}
