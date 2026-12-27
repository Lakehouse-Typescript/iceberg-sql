import { SqlError } from '../../shared/errors.ts';
import { requireValue } from '../../shared/require-value.ts';
import type { Expr, ExprCall } from '../../parser/ast.ts';
import type {
  ColumnCursor, Evaluate, ExpressionContext,
} from '../../expression/expression.ts';
import {
  compileExpression,
  compileColumnExpression,
  expressionChildren,
  expressionType,
  isAggregate,
} from '../../expression/expression.ts';
import type { SqlRow, SqlType, SqlValue } from '../../values/values.ts';
import { decimal, truth, rowKey } from '../../values/values.ts';
import type { GroupingPlan } from './grouping.ts';
import type {
  FactorizedAggregateGroup,
  FactorizedNumericGroup,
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
import {
  automaticAggregateSpill, workingMemory,
} from '../../runtime/working-memory.ts';
import {
  executeGroupingSets,
  executeRowAggregates,
} from './aggregate-groups.ts';
import type { Group, GroupOperations } from './aggregate-groups.ts';
import { prepareSpillExpressions } from './aggregate-spill-preparation.ts';
import { executeAutomaticGroups } from './automatic-aggregate-spill.ts';
import { groupOperations, stateAt } from './aggregate-group-operations.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';
import {
  prepareWindowCounts, prepareWindowPrefix, prepareWindowTree,
} from 'spark-typescript/execution';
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
  const prepare = hasSubqueryExpression(call, context)
    ? (row: SqlRow) => prepareAggregateCallSubqueries(call, row, context)
    : undefined;
  return async (
    rows: readonly SqlRow[],
    signal?: AbortSignal,
    memory?: MemoryReservation,
  ) => {
    const kernel = {
      create: spec.create,
      add: (state: Accumulator, row: SqlRow) => spec.add(state, row, memory),
      merge: spec.merge,
      finish: spec.finish,
    };
    if (prefixRange) {
      return prepareWindowCounts(rows, {
        ...kernel,
        finish: (state) => requireBigint(spec.finish(state),
          'window COUNT result'),
      }, { signal, prepare, reserveBytes: (bytes) => memory?.adjust(bytes) });
    }
    if (prefix) {
      return prepareWindowPrefix(rows, kernel, { signal, prepare });
    }
    return prepareWindowTree(rows, kernel, {
      signal,
      prepare,
      reserveStates: (slots) =>
        memory?.adjust(slots * memoryEstimateBytes.aggregateState),
      wrapError: (error) => new SqlError('INTERNAL_ERROR', String(error)),
    });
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
    vectors.every(({ slot, filter }) => slot === 'rows' && !filter)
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
  const cursor = { vectors: [] as readonly ColumnVector[], index: 0 };
  const add = (
    group: Group,
    columns: readonly ColumnVector[],
    row: number,
    memory?: MemoryReservation,
  ) => {
    cursor.vectors = columns;
    cursor.index = row;
    for (const [index, { slot, add, filter }] of vectors.entries()) {
      if (filter && truth(filter(cursor)) !== true) {continue;}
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
  const collectDirect = (
      input: AsyncIterable<SqlColumnBatch, unknown, unknown>,
      signal: AbortSignal | undefined,
      memory: MemoryReservation | undefined,
    ) =>
      groupColumnBatches(
        indices!, context.columns, initial, add,
          undefined, undefined, undefined, indices!,
      )(
        input, signal, Infinity, memory,
      )
  const collectExpressions = (
    input: AsyncIterable<SqlColumnBatch, unknown, unknown>,
    signal: AbortSignal | undefined,
    memory: MemoryReservation | undefined,
    keep?: (cursor: ColumnCursor) => boolean,
  ) => groupExpressionColumnBatches(
    keys, context.columns, initial, add,
    expressionColumnSlots(grouping.keys, context), keyTypes,
    grouping.keys.map(expr => compileColumnExpression(expr, context)), keep,
  )(input, signal, memory);
  const collect = indices ? collectDirect : collectExpressions;
  return async function* (
    input: AsyncIterable<SqlColumnBatch, unknown, unknown>,
    signal?: AbortSignal,
    keep?: (cursor: ColumnCursor) => boolean,
  ) {
    const memory = workingMemory(signal)?.reserve('Aggregate');
    try {
      const groups = requireValue(
        await (keep ? collectExpressions(input, signal,
          memory, keep) : collect(input, signal, memory)),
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
  const operations = groupOperations(specs, context.columns.length);
  const { initial, empty, result } = operations;
  const groupingOffset = context.columns.length + specs.length;
  const spillPreparation = prepareSpillExpressions(grouping, calls, context);
  const sets = grouping.sets;
  const automaticSpillEligible = Boolean(grouping.keys.length && !sets &&
    calls.length && calls.every((call) =>
      ['count', 'sum', 'avg'].includes(call.function.name) && !call.distinct));
  const automaticKeys = bindVectors && automaticSpillEligible
    ? grouping.keys.map(expr => compileColumnExpression(expr,
      context)) : undefined;
  const automaticVectors = specs.map(({ vector }) => vector);
  const automaticColumns = automaticKeys && automaticVectors.every(
    (vector): vector is VectorAggregate => vector !== undefined,
  ) ? { keys: automaticKeys, vectors: automaticVectors } : undefined;
  const executeColumns =
    bindVectors && columnInput?.decimalCoefficients
      ? prepareColumnAggregation(grouping.keys, uniqueCalls, context)
      : undefined;
  return {
    canAutoSpill: automaticSpillEligible,
    context: { ...context, computed },
    uniqueCalls,
    groupingOffset,
    emptyRow: () => result(empty()),
    executeColumns,
    executeAutomaticColumns: automaticColumns
      ? (
          input: AsyncIterable<SqlRow, unknown, unknown>,
          batches: AsyncIterable<SqlColumnBatch, unknown, unknown>,
          signal?: AbortSignal,
          keep?: (cursor: ColumnCursor) => boolean,
        ) => {
          const cursor = { vectors: [] as readonly ColumnVector[], index: 0 };
          return executeAutomaticGroups(keys,
            operations, input, signal, undefined,
            spillPreparation, {
              batches,
              ...(keep &&
                { keep: (vectors: readonly ColumnVector[], index: number) => {
                cursor.vectors = vectors;
                cursor.index = index;
                return keep(cursor);
              } }),
              key(vectors, index) {
                cursor.vectors = vectors;
                cursor.index = index;
                return rowKey(automaticColumns.keys.map(
                  evaluate => evaluate(cursor))
                );
              },
              ...(keyTypes.length === 1 && keyTypes[0] === 'bigint' ? {
                scalarKey(vectors: readonly ColumnVector[],
                  index: number): SqlValue {
                  cursor.vectors = vectors;
                  cursor.index = index;
                  const value = automaticColumns.keys[0]!(cursor);
                  if (typeof value === 'bigint' || value === null) {
                    return value;
                  }
                  if (typeof value === 'number' &&
                    Number.isSafeInteger(value)) {
                    return BigInt(value);
                  }
                  return rowKey([value]);
                },
                serializeScalarKey(value: SqlValue) {
                  return typeof value === 'string' ? value : rowKey([value]);
                },
              } : {}),
              row(vectors, index) {
                return vectors.map(vector => vector.get(index));
              },
              accumulate(group, vectors, index, memory) {
                cursor.vectors = vectors;
                cursor.index = index;
                for (const [slot,
                  vector] of automaticColumns.vectors.entries()) {
                  if (vector.filter && truth(vector.filter(cursor)) !== true) {
                    continue;
                  }
                  const value = vector.slot === 'rows' ? 1 :
                    requireValue(vectors[vector.slot],
                      'Missing aggregate input column').get(index);
                  vector.add(stateAt(group, slot), value, null, memory);
                }
              },
            });
        }
      : undefined,
    executeVectorColumns:
      bindVectors && !executeColumns
        ? vectorExecution(grouping, context, keys, keyTypes, specs, operations)
        : undefined,
    execute(
      input: AsyncIterable<SqlRow, unknown, unknown>,
      signal?: AbortSignal,
      batches?: AsyncIterable<RowBatch, unknown, unknown>,
    ) {
      if (automaticSpillEligible && automaticAggregateSpill(signal)) {
        return executeAutomaticGroups(
          keys, operations, input, signal, batches, spillPreparation,
        );
      }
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
    executeJoinTotals(
      slot: number,
      totals: { count: bigint; sum: bigint | null },
      signal?: AbortSignal,
      decimalScale?: number,
    ) {
      const row = new Array<SqlValue>(context.columns.length).fill(null);
      row[slot] = totals.sum === null || decimalScale === undefined
        ? totals.sum : decimal(totals.sum, decimalScale);
      const combined: GroupOperations = {
        ...operations,
        initial: () => initial(row),
        accumulate(group, _row, memory) {
          for (const [index, spec] of specs.entries()) {
            if (uniqueCalls[index]?.function.name === 'count') {
              spec.addWeighted(stateAt(group, index),
                row, totals.count, memory);
            } else {
              spec.add(stateAt(group, index), row, memory);
            }
          }
        },
      };
      async function* input() { yield row; }
      return executeRowAggregates(keys, combined,
        input(), signal, undefined, keyTypes);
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
    executeNumericGroups(
      input: AsyncIterable<FactorizedNumericGroup, unknown, unknown>,
      slot: number,
      signal?: AbortSignal,
    ) {
      const width = context.columns.length;
      const combined: GroupOperations = {
        ...operations,
        initial: row => initial(row.slice(0, width)),
        accumulate(group, row, memory) {
          const count = requireBigint(row[width], 'factorized row count');
          const sumRow = row.slice(0, width);
          sumRow[slot] = row[width + 1] ?? null;
          for (const [index, spec] of specs.entries()) {
            const state = stateAt(group, index);
            if (uniqueCalls[index]?.function.name === 'count') {
              spec.addWeighted(state, row, count, memory);
            } else {
              spec.add(state, sumRow, memory);
            }
          }
        },
      };
      async function* rows() {
        for await (const group of input) {
          yield [...group.row, group.rowCount, group.sum];
        }
      }
      return executeRowAggregates(keys, combined,
        rows(), signal, undefined, keyTypes);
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
