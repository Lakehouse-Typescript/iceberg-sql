import { SqlError } from '../../shared/errors.ts';
import type { Expr, ExprCall } from '../../parser/ast.ts';
import type {
  Evaluate, ExpressionContext,
} from '../../expression/expression.ts';
import {
  compileExpression,
  expressionChildren,
  expressionKey,
  isAggregate,
} from '../../expression/expression.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';
import type { GroupingPlan } from './grouping.ts';
import type {
  FactorizedAggregateGroup,
  RowBatch,
} from '../../query-plan/plan.ts';
import type {
  ColumnBatch, ColumnVector,
} from '../../table-source/source.ts';
import {
  groupColumnBatches, groupingColumnSlots,
  prepareColumnAggregation,
} from './column-aggregate.ts';
import { groupExpressionColumnBatches } from './column-groups.ts';

import { specification } from './aggregate-specification.ts';
import type {
  Accumulator,
  AggregateSpec,
  VectorAggregate,
} from './aggregate-specification.ts';
import { requireValue } from '../../shared/require-value.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import {
  executeGroupingSets,
  executeRowAggregates,
} from './aggregate-groups.ts';
import type { Group, GroupOperations } from './aggregate-groups.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';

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

function shareArithmetic(
  calls: readonly ExprCall[],
  context: ExpressionContext,
): ExpressionContext {
  const expressions = new Map<string, Expr[]>();
  function visit(expr: Expr): boolean {
    if (context.computed?.has(expr) || context.subqueries?.has(expr)) {
      return false;
    }
    let pure = true;
    for (const child of expressionChildren(expr)) {
      if (!visit(child)) {
        pure = false;
      }
    }
    if (
      expr.type === 'binary' &&
      (expr.op === '+' || expr.op === '-' || expr.op === '*') &&
      pure
    ) {
      const key = expressionKey(expr, context.columns);
      const known = expressions.get(key);
      if (known) {
        known.push(expr);
      } else {
        expressions.set(key, [expr]);
      }
      return true;
    }
    return (
      expr.type === 'ref' ||
      expr.type === 'integer' ||
      expr.type === 'numeric' ||
      expr.type === 'parameter'
    );
  }
  for (const call of calls) {
    for (const arg of call.args) {
      visit(arg);
    }
  }
  const computed = new Map(context.computed);
  const shared = { ...context, computed };
  for (const matches of expressions.values()) {
    const [first, second] = matches;
    if (!first || !second) {
      continue;
    }
    const read = compileExpression(first, shared);
    let previous: SqlRow | undefined;
    let value: SqlValue = null;
    const memoize = (row: SqlRow) => {
      if (row !== previous) {
        value = read(row);
        previous = row;
      }
      return value;
    };
    for (const match of matches) {
      computed.set(match, memoize);
    }
  }
  return shared;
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
  return (
    rows: readonly SqlRow[],
    signal?: AbortSignal,
    memory?: MemoryReservation,
  ) => {
    if (prefix) {
      if (!prefixRange) {
        const state = spec.create();
        let cursor = 0;
        let value = spec.finish(state);
        return (_start: number, end: number) => {
          while (cursor < end) {
            signal?.throwIfAborted();
            spec.add(
              state,
              requireValue(rows[cursor], 'Missing window input row'),
              memory,
            );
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
        signal?.throwIfAborted();
        spec.add(
          state,
          requireValue(rows[index], 'Missing window input row'),
          memory,
        );
        values[index] = spec.finish(state);
      }
      const emptyValue = spec.finish(spec.create());
      return (start: number, end: number) => {
        const right = end === 0
          ? emptyValue
          : requireValue(values[end - 1], 'Missing prefix aggregate value');
        const left = start === 0
          ? emptyValue
          : requireValue(values[start - 1], 'Missing prefix aggregate value');
        if (typeof right !== 'bigint' || typeof left !== 'bigint') {
          throw new SqlError(
            'INTERNAL_ERROR',
            'COUNT window prefix must return an integer',
          );
        }
        return right - left;
      };
    }
    let width = 1;
    while (width < rows.length) {
      width *= 2;
    }
    memory?.adjust(width * 2 * memoryEstimateBytes.aggregateState);
    const tree: Accumulator[] = new Array(width * 2);
    const stateAt = (index: number) =>
      requireValue(tree[index], 'Missing frame aggregate state');
    for (let i = 0; i < width; i++) {
      signal?.throwIfAborted();
      const row = rows[i];
      const state = row ? spec.create() : empty;
      if (row) {
        spec.add(state, row, memory);
      }
      tree[width + i] = state;
    }
    for (let i = width - 1; i > 0; i--) {
      tree[i] = spec.merge(stateAt(2 * i), stateAt(2 * i + 1));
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
  };
}

function vectorExecution(
  grouping: GroupingPlan,
  context: ExpressionContext,
  keys: readonly Evaluate[],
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
      input: AsyncIterable<ColumnBatch, unknown, unknown>,
      signal?: AbortSignal,
    ) {
      let count = 0n;
      for await (const { rowCount } of input) {
        signal?.throwIfAborted();
        count += BigInt(rowCount);
      }
      yield [
        ...context.columns.map(() => null),
        ...vectors.map(() => count),
      ];
    };
  }
  const add = (
    group: Group,
    columns: readonly ColumnVector[],
    row: number,
  ) => {
    for (const [index, { slot, add }] of vectors.entries()) {
      add(
        stateAt(group, index),
        slot === 'rows'
          ? 1
          : requireValue(columns[slot], 'Missing aggregate column').get(row),
        null,
      );
    }
  };
  const collect = indices
    ? groupColumnBatches(indices, context.columns, initial, add)
    : groupExpressionColumnBatches(keys, context.columns, initial, add);
  return async function* (
    input: AsyncIterable<ColumnBatch, unknown, unknown>,
    signal?: AbortSignal,
  ) {
    const groups = requireValue(
      await collect(input, signal),
      'Missing vector aggregate groups',
    );
    for (const group of groups) {
      signal?.throwIfAborted();
      yield result(group);
    }
  };
}

function stateAt(group: Group, index: number): Accumulator {
  return requireValue(group.accumulators[index], 'Missing aggregate state');
}

function executeFactorizedAggregation(
  keys: readonly Evaluate[],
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
      const rowCount = row[width];
      const distinctCount = row[width + 1];
      if (typeof rowCount !== 'bigint' || typeof distinctCount !== 'bigint') {
        throw new SqlError(
          'INTERNAL_ERROR',
          'Expected a factorized aggregate group',
        );
      }
      for (const [index, spec] of specs.entries()) {
        const add = spec.addFactorized;
        if (!add) {
          throw new SqlError(
            'INTERNAL_ERROR',
            'Unsupported factorized aggregate',
          );
        }
        add(stateAt(group, index), rowCount, distinctCount);
      }
    },
  };
  const rows = async function* (): AsyncGenerator<SqlRow, void, unknown> {
    for await (const { row, rowCount, distinctCount } of input) {
      yield [...row, rowCount, distinctCount];
    }
  };
  return executeRowAggregates(keys, factorized, rows(), signal);
}

export function prepareAggregation(
  grouping: GroupingPlan,
  calls: readonly ExprCall[],
  context: ExpressionContext,
  columnInput?: { decimalCoefficients?: boolean },
) {
  const keys = grouping.keys.map((expr) => compileExpression(expr, context));
  const aggregateContext = shareArithmetic(calls, context);
  const bindVectors = Boolean(columnInput && !grouping.sets);
  const computed = new Map(context.computed);
  const signatures = new Map<string, number>();
  const specs: AggregateSpec[] = [];
  const uniqueCalls: ExprCall[] = [];
  for (const call of calls) {
    const signature = JSON.stringify(call);
    let index = signatures.get(signature);
    if (index === undefined) {
      index = specs.length;
      signatures.set(signature, index);
      specs.push(specification(call, aggregateContext, bindVectors));
      uniqueCalls.push(call);
    }
    const slot = context.columns.length + index;
    computed.set(call, (row) =>
      requireValue(row[slot], 'Missing aggregate output'),
    );
  }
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
        ? vectorExecution(grouping, context, keys, specs, operations)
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
          )
        : executeRowAggregates(keys, operations, input, signal, batches);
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
          const weight = row[weightSlot];
          if (typeof weight !== 'bigint') {
            throw new SqlError(
              'INTERNAL_ERROR',
              'Expected a weighted aggregate row',
            );
          }
          for (const [index, spec] of specs.entries()) {
            spec.addWeighted(stateAt(group, index), row, weight, memory);
          }
        },
      };
      return executeRowAggregates(keys, weighted, input, signal);
    },
    executeFactorized(
      input: AsyncIterable<FactorizedAggregateGroup, unknown, unknown>,
      signal?: AbortSignal,
    ) {
      return executeFactorizedAggregation(
        keys,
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
