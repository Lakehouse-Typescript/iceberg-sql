import { SqlError } from '../../shared/errors.ts';
import { requireValue } from '../../shared/require-value.ts';
import type { Expr, ExprCall } from '../../parser/ast.ts';
import type {
  Evaluate, ExpressionContext,
} from '../../expression/expression.ts';
import {
  compileExpression,
  expressionChildren,
  expressionType,
  isAggregate,
} from '../../expression/expression.ts';
import type { SqlRow, SqlType, SqlValue } from '../../values/values.ts';
import type { GroupingPlan } from './grouping.ts';
import type {
  FactorizedAggregateGroup,
  RowBatch,
} from '../../query-plan/plan.ts';
import type {
  SqlColumnBatch, ColumnVector,
} from '../../table-source/source.ts';
import {
  groupColumnBatches, groupingColumnSlots,
  prepareColumnAggregation,
} from './column-aggregate.ts';
import { groupExpressionColumnBatches } from './column-groups.ts';
import {
  expressionColumnSlots,
  shareArithmetic,
} from './aggregate-expression.ts';

import type {
  Accumulator,
  AggregateSpec,
  VectorAggregate,
} from './aggregate-specification.ts';
import {
  specification,
} from './aggregate-specification.ts';
import { prepareAggregateSpecifications } from './aggregate-prepare.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import { workingMemory } from '../../runtime/working-memory.ts';
import {
  executeGroupingSets,
  executeRowAggregates,
} from './aggregate-groups.ts';
import type { Group, GroupOperations } from './aggregate-groups.ts';
import { prepareSpillExpressions } from './aggregate-spill-preparation.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';
import {
  cooperativeYield,
  cooperativeYieldDue,
} from '../../runtime/cooperative.ts';
import {
  hasSubqueryExpression,
  prepareAggregateCallSubqueries,
} from '../subquery/subquery-evaluate.ts';

function requireBigint(value: SqlValue | undefined, label: string): bigint {
  const resolved = requireValue(value, `Missing ${label}`);
  if (typeof resolved !== 'bigint') {
    throw new SqlError('INTERNAL_ERROR', `Expected ${label} to be a bigint`);
  }
  return resolved;
}

export function collectAggregates(expressions: readonly Expr[]): ExprCall[] {
  const result: ExprCall[] = [];
  function visit(expression: Expr): void {
    if (isAggregate(expression)) {
      result.push(expression);
    } else {
      expressionChildren(expression).forEach(visit);
    }
  }
  expressions.forEach(visit);
  return result;
}

async function prepareFrameTree(
  spec: AggregateSpec,
  empty: Accumulator,
  rows: readonly SqlRow[],
  signal: AbortSignal | undefined,
  memory: MemoryReservation | undefined,
  prepare: ((row: SqlRow) => Promise<boolean>) | undefined,
) {
  let width = 1;
  while (width < rows.length) {
    width *= 2;
  }
  memory?.adjust(width * 2 * memoryEstimateBytes.aggregateState);
  const tree: (Accumulator | Error | undefined)[] = new Array(width * 2);
  const stateAt = (index: number) => {
    const value = requireValue(tree[index], 'Missing aggregate tree state');
    if (value instanceof Error) {
      throw value;
    }
    return value;
  };
  for (let i = 0; i < width; i++) {
    if (cooperativeYieldDue(signal, i + 1)) {
      await cooperativeYield(signal);
    }
    const row = rows[i];
    const state = row ? spec.create() : empty;
    if (row && (!prepare || await prepare(row))) {
      spec.add(state, row, memory);
    }
    tree[width + i] = state;
  }
  for (let i = width - 1; i > 0; i--) {
    if (cooperativeYieldDue(signal, width - i)) {
      await cooperativeYield(signal);
    }
    try {
      tree[i] = spec.merge(stateAt(2 * i), stateAt(2 * i + 1));
    } catch (error) {
      tree[i] = error instanceof Error
        ? error
        : new SqlError('INTERNAL_ERROR', String(error));
    }
  }
  let previousStart = -1,
    previousEnd = -1;
  let value: SqlValue = null;
  return (start: number, end: number): SqlValue => {
    if (previousStart === start && previousEnd === end) {
      return value;
    }
    let left = empty;
    let right = empty;
    for (
      let leftNodeIndex = start + width,
        rightNodeIndex = end + width;
      leftNodeIndex < rightNodeIndex;
      leftNodeIndex = Math.floor(leftNodeIndex / 2),
        rightNodeIndex = Math.floor(rightNodeIndex / 2)
    ) {
      if (leftNodeIndex % 2) {
        left = spec.merge(left, stateAt(leftNodeIndex++));
      }
      if (rightNodeIndex % 2) {
        right = spec.merge(stateAt(--rightNodeIndex), right);
      }
    }
    previousStart = start;
    previousEnd = end;
    value = spec.finish(spec.merge(left, right));
    return value;
  };
}

export function prepareFrameAggregate(
  call: ExprCall,
  context: ExpressionContext,
  prefix = false,
  prefixRange = false,
) {
  if (call.distinct) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'Window aggregates require a non-DISTINCT argument',
    );
  }
  const spec = specification(call, context);
  const empty = spec.create();
  const prepare = hasSubqueryExpression(call, context)
    ? (row: SqlRow) => prepareAggregateCallSubqueries(call, row, context)
    : undefined;
  return async (
    rows: readonly SqlRow[],
    signal?: AbortSignal,
    memory?: MemoryReservation,
  ) => {
    if (prefix) {
      if (!prefixRange) {
        const state = spec.create();
        let cursor = 0;
        let work = 0;
        let value = spec.finish(state);
        return async (_start: number, end: number) => {
          while (cursor < end) {
            if (cooperativeYieldDue(signal, ++work)) {
              await cooperativeYield(signal);
            }
            const row = requireValue(
              rows[cursor],
              'Missing window aggregate row',
            );
            if (!prepare || await prepare(row)) {
              spec.add(state, row, memory);
            }
            cursor++;
            value = spec.finish(state);
          }
          return value;
        };
      }
      const values: SqlValue[] = new Array(rows.length);
      const state = spec.create();
      memory?.adjust(rows.length * memoryEstimateBytes.valueSlot);
      for (let index = 0; index < rows.length; index++) {
        if (cooperativeYieldDue(signal, index + 1)) {
          await cooperativeYield(signal);
        }
        const row = requireValue(rows[index], 'Missing window aggregate row');
        if (!prepare || await prepare(row)) {
          spec.add(state, row, memory);
        }
        values[index] = spec.finish(state);
      }
      const emptyValue = spec.finish(spec.create());
      return (start: number, end: number) => {
        const right = end === 0
          ? emptyValue
          : requireValue(values[end - 1], 'Missing trailing COUNT result');
        const left = start === 0
          ? emptyValue
          : requireValue(values[start - 1], 'Missing trailing COUNT result');
        return requireBigint(right, 'trailing COUNT result') -
          requireBigint(left, 'trailing COUNT result');
      };
    }
    return prepareFrameTree(spec, empty, rows, signal, memory, prepare);
  };
}

function vectorExecution(
  grouping: GroupingPlan,
  context: ExpressionContext,
  keys: readonly Evaluate[],
  keyTypes: readonly SqlType[],
  specs: readonly AggregateSpec[],
  { initial, result }: GroupOperations,
) {
  const indices = groupingColumnSlots(grouping.keys, context);
  const vectors = specs.map(({ vector }) => vector);
  if (
    !vectors.every(
      (vector): vector is VectorAggregate => vector !== undefined,
    )
  ) {
    return;
  }
  if (
    indices?.length === 0 &&
    vectors.length &&
    vectors.every(({ slot }) => slot === 'rows')
  ) {
    return async function* (
      input: AsyncIterable<SqlColumnBatch, unknown, unknown>,
      signal?: AbortSignal,
    ) {
      const memory = workingMemory(signal)?.reserve('Aggregate');
      try {
        memory?.adjust(
          memoryEstimateBytes.aggregateBase +
            vectors.length * memoryEstimateBytes.aggregateState +
            context.columns.length * memoryEstimateBytes.valueSlot,
        );
        let count = 0n;
        for await (const { rowCount } of input) {
          signal?.throwIfAborted();
          count += BigInt(rowCount);
        }
        yield [
          ...context.columns.map(() => null),
          ...vectors.map(() => count),
        ];
      } finally {
        memory?.release();
      }
    };
  }
  const add = (
    group: Group,
    columns: readonly ColumnVector[],
    row: number,
    memory?: MemoryReservation,
  ) => {
    for (const [index, { slot, add }] of vectors.entries()) {
      add(
        stateAt(group, index),
        slot === 'rows'
          ? 1
          : requireValue(columns[slot], 'Missing aggregate input column')
            .get(row),
        null,
        memory,
      );
    }
  };
  const collect = indices
    ? (
      input: AsyncIterable<SqlColumnBatch, unknown, unknown>,
      signal: AbortSignal | undefined,
      memory: MemoryReservation | undefined,
    ) =>
      groupColumnBatches(indices, context.columns, initial, add)(
        input, signal, Infinity, memory,
      )
    : (
      input: AsyncIterable<SqlColumnBatch, unknown, unknown>,
      signal: AbortSignal | undefined,
      memory: MemoryReservation | undefined,
    ) =>
      groupExpressionColumnBatches(
        keys,
        context.columns,
        initial,
        add,
        expressionColumnSlots(grouping.keys, context),
        keyTypes,
      )(input, signal, memory);
  return async function* (
    input: AsyncIterable<SqlColumnBatch, unknown, unknown>,
    signal?: AbortSignal,
  ) {
    const memory = workingMemory(signal)?.reserve('Aggregate');
    try {
      const groups = requireValue(
        await collect(input, signal, memory),
        'Aggregate group collection did not complete',
      );
      for (const group of groups) {
        signal?.throwIfAborted();
        yield result(group);
      }
    } finally {
      memory?.release();
    }
  };
}

function stateAt(group: Group, index: number): Accumulator {
  return requireValue(
    group.accumulators[index],
    `Missing aggregate state at index ${index}`,
  );
}

function executeFactorizedAggregation(
  keys: readonly Evaluate[],
  keyTypes: readonly SqlType[],
  specs: readonly AggregateSpec[],
  operations: GroupOperations,
  initial: (row: SqlRow) => Group,
  width: number,
  input: AsyncIterable<FactorizedAggregateGroup, unknown, unknown>,
  signal?: AbortSignal,
) {
  const factorized: GroupOperations = {
    ...operations,
    initial: (row) => initial(row.slice(0, width)),
    accumulate(group, row) {
      const exactRowCount = requireBigint(row[width], 'factorized row count');
      const exactDistinctCount = requireBigint(
        row[width + 1],
        'factorized distinct count',
      );
      for (const [index, spec] of specs.entries()) {
        const add = requireValue(
          spec.addFactorized,
          'Missing factorized aggregate operation',
        );
        add(stateAt(group, index), exactRowCount, exactDistinctCount);
      }
    },
  };
  const rows = async function* (): AsyncGenerator<SqlRow, void, unknown> {
    for await (const { row, rowCount, distinctCount } of input) {
      yield [...row, rowCount, distinctCount];
    }
  };
  return executeRowAggregates(
    keys,
    factorized,
    rows(),
    signal,
    undefined,
    keyTypes,
  );
}

export function prepareAggregation(
  grouping: GroupingPlan,
  calls: readonly ExprCall[],
  context: ExpressionContext,
  columnInput?: { decimalCoefficients?: boolean },
) {
  const keys = grouping.keys.map((expr) => compileExpression(expr, context));
  const keyTypes = grouping.keys.map((expr) => expressionType(expr, context));
  const sharedContext = shareArithmetic(calls, context);
  const bindVectors = Boolean(columnInput && !grouping.sets);
  const { computed, specs, uniqueCalls } = prepareAggregateSpecifications(
    calls,
    context,
    sharedContext,
    bindVectors,
  );
  const initial = (row: SqlRow): Group => ({
    row,
    accumulators: specs.map((spec) => spec.create()),
  });
  const empty = () => initial(context.columns.map(() => null));
  const result = (group: Group): SqlRow => [
    ...group.row,
    ...specs.map((spec, i) => spec.finish(stateAt(group, i))),
  ];
  const accumulate = (
    group: Group, row: SqlRow, memory?: MemoryReservation,
  ) => {
    for (const [index, spec] of specs.entries()) {
      spec.add(stateAt(group, index), row, memory);
    }
  };
  const groupingOffset = context.columns.length + specs.length;
  const operations = { initial, empty, result, accumulate };
  const spillPreparation = prepareSpillExpressions(grouping, calls, context);
  const sets = grouping.sets;
  const executeColumns =
    bindVectors && columnInput?.decimalCoefficients
      ? prepareColumnAggregation(grouping.keys, uniqueCalls, context)
      : undefined;
  return {
    context: { ...context, computed },
    groupingOffset,
    emptyRow: () => result(empty()),
    executeColumns,
    executeVectorColumns:
      bindVectors && !executeColumns
        ? vectorExecution(grouping, context, keys, keyTypes, specs, operations)
        : undefined,
    execute(
      input: AsyncIterable<SqlRow, unknown, unknown>,
      signal?: AbortSignal,
      batches?: AsyncIterable<RowBatch, unknown, unknown>,
    ) {
      return sets
        ? executeGroupingSets(
            grouping,
            sets,
            keys,
            context,
            operations,
            input,
            signal,
            spillPreparation,
          )
        : executeRowAggregates(
            keys,
            operations,
            input,
            signal,
            batches,
            keyTypes,
            spillPreparation,
          );
    },
    executeWeighted(
      input: AsyncIterable<SqlRow, unknown, unknown>,
      weightSlot: number,
      signal?: AbortSignal,
    ) {
      const weighted: GroupOperations = {
        ...operations,
        initial: (row) => initial(row.slice(0, context.columns.length)),
        accumulate(group, row, memory) {
          const weight = requireBigint(row[weightSlot], 'aggregate weight');
          for (const [index, spec] of specs.entries()) {
            spec.addWeighted(stateAt(group, index), row, weight, memory);
          }
        },
      };
      return executeRowAggregates(
        keys,
        weighted,
        input,
        signal,
        undefined,
        keyTypes,
      );
    },
    executeFactorized(
      input: AsyncIterable<FactorizedAggregateGroup, unknown, unknown>,
      signal?: AbortSignal,
    ) {
      return executeFactorizedAggregation(
        keys,
        keyTypes,
        specs,
        operations,
        initial,
        context.columns.length,
        input,
        signal,
      );
    },
  };
}
