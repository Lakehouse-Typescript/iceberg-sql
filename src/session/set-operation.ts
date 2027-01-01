import { invalidArgument } from '../shared/errors.ts';
import { columnIndex, compileExpression } from '../expression/expression.ts';
import { orderCapacity, orderKey, sortRows } from '../runtime/ordering.ts';
import type { OrderKey } from '../runtime/ordering.ts';
import {
  batchesFor,
  filterBatch,
  flattenBatches,
  mapBatch,
  transformBatches,
} from '../query-plan/plan.ts';
import type { Relation, RowBatch } from '../query-plan/plan.ts';
import { requireValue } from '../shared/require-value.ts';
import { memoryEstimateBytes } from '../runtime/memory-estimates.ts';
import {
  estimatePageRows,
  queryBound,
} from '../query/select/select-shaping.ts';
import type { QueryTail, SetStatement } from '../parser/ast.ts';
import { hashKey, rowKey } from '../values/values.ts';
import type { HashKey, SqlRow, SqlValue } from '../values/values.ts';
import type { SqlColumnBatch } from '../table-source/source.ts';
import { setColumn, setPromoter } from './set-column.ts';
import {
  canonicalDistinctRow,
  paginate,
} from '../query/select/select-stream.ts';
import {
  measureColumnBatches, measureRows, profiled,
} from '../runtime/profile.ts';
import {
  addMemoryTrackedSetValue,
  valueBytes,
  workingMemory,
} from '../runtime/working-memory.ts';
import {
  cooperativeYield,
  cooperativeYieldInterval,
  cooperativeYieldsEnabled,
} from '../runtime/cooperative.ts';

const setOperators = {
  union: 'Union',
  intersect: 'Intersect',
  except: 'Except',
};
const setEntryBytes = memoryEstimateBytes.hashEntryKey;

function inputBatches(input: Relation, signal?: AbortSignal) {
  return batchesFor(input, signal) ?? (async function* () {
    for await (const row of input.rows(signal)) {
      yield [row];
    }
  })();
}

async function* scalarBatches(input: Relation, signal?: AbortSignal) {
  if (input.columnBatches) {
    for await (const { rowCount, vectors } of input.columnBatches(signal)) {
      const vector = requireValue(vectors[0], 'Missing set column vector');
      yield (function* () {
        for (let index = 0; index < rowCount; index++) {
          signal?.throwIfAborted();
          yield vector.get(index);
        }
      })();
    }
    return;
  }
  yield* transformBatches(
    inputBatches(input, signal),
    (batch) => mapBatch(
      batch,
      (row) => requireValue(row[0], 'Missing set value'),
      signal,
    ),
    signal,
    true,
    workingMemory(signal),
  );
}

interface SetReader<Input> {
  readonly batches: (input: Relation, signal?: AbortSignal) =>
    AsyncIterable<RowBatch<Input>, unknown, unknown>;
  readonly promote: (value: Input) => Input;
  readonly keyOf: (value: Input) => HashKey;
  readonly rowOf: (value: Input) => SqlRow;
}

function setReader<Input>(
  { operation, all }: SetStatement,
  left: Relation,
  right: Relation,
  { batches, promote, keyOf, rowOf }: SetReader<Input>,
) {
  const output = operation === 'union' && !all
    ? (value: Input) => canonicalDistinctRow(rowOf(value))
    : rowOf;
  return async function* (signal?: AbortSignal):
    AsyncGenerator<RowBatch, void, unknown> {
    const read = (input: Relation, accepts?: (key: HashKey) => boolean) =>
      transformBatches(
        batches(input, signal),
        (batch) => {
          const promoted = mapBatch(batch, promote, signal);
          const accepted = accepts
            ? filterBatch(
                promoted,
                (value) => accepts(keyOf(value)),
                signal,
              )
            : promoted;
          return mapBatch(accepted, output, signal);
        },
        signal,
        false,
      );
    const indexRight = async (add: (key: HashKey) => void) => {
      let count = 0;
      for await (const batch of batches(right, signal)) {
        for await (const value of batch) {
          if (signal && ++count % cooperativeYieldInterval === 0 &&
            cooperativeYieldsEnabled(signal)) {
            await cooperativeYield(signal);
          } else {
            signal?.throwIfAborted();
          }
          add(keyOf(promote(value)));
        }
      }
    };
    if (operation === 'union' && all) {
      yield* read(left);
      yield* read(right);
      return;
    }
    const memory = workingMemory(signal)?.reserve(setOperators[operation]);
    try {
      if (!all) {
        const keys = new Set<HashKey>();
        const remember = (key: HashKey) => {
          return addMemoryTrackedSetValue(keys, key, memory, setEntryBytes);
        };
        if (operation !== 'union') {
          await indexRight(memory ? remember : (key) => keys.add(key));
        }
        const accept = operation === 'intersect'
          ? (key: HashKey) => {
              const matched = keys.delete(key);
              if (matched) {
                memory?.adjust(-valueBytes(key) - setEntryBytes);
              }
              return matched;
            }
          : remember;
        yield* read(left, accept);
        if (operation === 'union') {
          yield* read(right, accept);
        }
        return;
      }
      const counts = new Map<HashKey, number>();
      await indexRight((key) => {
        const count = counts.get(key);
        if (count === undefined) {
          memory?.value(key, setEntryBytes);
        }
        counts.set(key, (count ?? 0) + 1);
      });
      yield* read(left, (key) => {
        const count = counts.get(key);
        if (count === 1) {
          counts.delete(key);
          memory?.adjust(-valueBytes(key) - setEntryBytes);
        } else if (count !== undefined) {
          counts.set(key, count - 1);
        }
        return operation === 'intersect'
          ? count !== undefined
          : count === undefined;
      });
    } finally {
      memory?.release();
    }
  };
}

function estimateSetRows(
  operation: SetStatement['operation'],
  left: number | undefined,
  right: number | undefined,
): number | undefined {
  switch (operation) {
    case 'union':
      return left === undefined || right === undefined
        ? undefined
        : left + right;
    case 'intersect':
      return left === undefined || right === undefined
        ? (left ?? right)
        : Math.min(left, right);
    case 'except':
      return left;
  }
}

export function setRelation(
  statement: SetStatement,
  left: Relation,
  right: Relation,
): Relation {
  const { operation, all } = statement;
  if (left.columns.length !== right.columns.length) {
    throw invalidArgument('Set operations require the same number of columns');
  }
  const columns = left.columns.map((column, index) => {
    const other = requireValue(right.columns[index], 'Missing set column');
    const output = setColumn(column, other);
    // Without a measure of overlap, the sum bounds the number of join keys.
    // Unknown counts stay unknown rather than assuming every row is unique.
    if (operation === 'union' && column.distinctValues !== undefined &&
      other.distinctValues !== undefined) {
      const distinctValues = column.distinctValues + other.distinctValues;
      return { ...output, distinctValues };
    }
    return output;
  });
  const promoters = columns.map(setPromoter);
  const single = promoters.length === 1 ? promoters[0] : undefined;
  const batches = single
    ? setReader(statement, left, right, {
        batches: scalarBatches,
        promote: single,
        keyOf: hashKey,
        rowOf: (value) => [value],
      })
    : setReader(statement, left, right, {
        batches: inputBatches,
        promote: (row) => row.map((value, index) =>
          requireValue(promoters[index], 'Missing set column')(value),
        ),
        keyOf: rowKey,
        rowOf: (row) => row,
      });
  const plan = {
    operator: setOperators[operation],
    detail: all ? 'ALL' : 'DISTINCT',
    inputs: [left.plan, right.plan],
  };
  const leftColumnBatches = left.columnBatches;
  const rightColumnBatches = right.columnBatches;
  const columnBatches =
    operation === 'union' && all &&
      leftColumnBatches && rightColumnBatches
      ? (signal?: AbortSignal) => {
          async function* concatenate(): AsyncGenerator<
            SqlColumnBatch, void, unknown
          > {
            const inputs = [
              {
                input: left,
                read: requireValue(
                  leftColumnBatches,
                  'Missing left column batch reader',
                ),
              },
              {
                input: right,
                read: requireValue(
                  rightColumnBatches,
                  'Missing right column batch reader',
                ),
              },
            ];
            for (const { input, read } of inputs) {
              for await (
                const { rowCount, vectors } of read.call(input, signal)
              ) {
                yield {
                  rowCount,
                  vectors: vectors.map((vector, index) => {
                    const promote = requireValue(
                      promoters[index], 'Missing set column promoter',
                    );
                    return { get: (row: number) => promote(vector.get(row)) };
                  }),
                };
              }
            }
          }
          return measureColumnBatches(plan, concatenate(), signal);
        }
      : undefined;
  return profiled({
    columns,
    estimatedRows: estimateSetRows(
      operation,
      left.estimatedRows,
      right.estimatedRows,
    ),
    plan,
    rows: (signal) => flattenBatches(batches(signal), signal),
    batches,
    ...(columnBatches && { columnBatches }),
  });
}

export function orderQuery(
  { orderBy, limit }: QueryTail,
  input: Relation,
  parameters: SqlRow,
): Relation {
  const context = { columns: input.columns, parameters };
  const order: OrderKey[] = (orderBy ?? []).map((item) => {
    const { by } = item;
    let evaluate: (row: SqlRow) => SqlValue;
    if (by.type === 'integer') {
      const position = Number(by.value) - 1;
      if (position < 0 || position >= input.columns.length) {
        throw invalidArgument('ORDER BY position is outside the result');
      }
      evaluate = (row) => requireValue(
        row[position], 'Missing ORDER BY value',
      );
    } else if (by.type === 'ref' && !by.table) {
      const position = columnIndex(input.columns, by);
      evaluate = (row) => requireValue(
        row[position], 'Missing ORDER BY value',
      );
    } else {
      evaluate = compileExpression(by, context);
    }
    return orderKey(item, evaluate);
  });
  const boundsContext = { columns: [], parameters };
  const skip = queryBound(limit?.offset, boundsContext, 0);
  const take = queryBound(limit?.limit, boundsContext, Infinity);
  const capacity = orderCapacity(take, skip);
  const sortStep = order.length
    ? {
        operator: capacity === Infinity ? 'Sort' : 'TopN',
        detail: capacity === Infinity ? undefined : `retain ${capacity}`,
        inputs: [input.plan],
      }
    : undefined;
  const limitStep = limit
    ? {
        operator: 'Limit',
        detail: `${take}, offset ${skip}`,
        inputs: [sortStep ?? input.plan],
      }
    : undefined;
  return {
    columns: input.columns,
    estimatedRows: estimatePageRows(input.estimatedRows, take, skip),
    plan: limitStep ?? sortStep ?? input.plan,
    rows(signal) {
      const source = (async function* () {
        yield* input.rows(signal);
      })();
      const rows = sortStep
        ? measureRows(
            sortStep,
            sortRows(
              source,
              (row) => ({
                row,
                keys: order.map(({ evaluate }) => evaluate(row)),
              }),
              order,
              capacity,
              signal,
              batchesFor(input, signal),
            ),
            signal,
          )
        : source;
      return limitStep
        ? measureRows(limitStep, paginate(rows, skip, take), signal)
        : rows;
    },
  };
}
