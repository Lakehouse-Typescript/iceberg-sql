import { invalidArgument } from '../shared/errors.ts';
import { columnIndex } from '../expression/expression.ts';
import { orderCapacity, orderKey, sortRows } from '../runtime/ordering.ts';
import type { OrderKey } from '../runtime/ordering.ts';
import {
  batchesFor,
  flattenBatches,
  transformBatches,
} from '../query-plan/plan.ts';
import type { Relation, RowBatch } from '../query-plan/plan.ts';
import { requireValue } from '../shared/require-value.ts';
import {
  estimatePageRows,
  queryBound,
} from '../query/select/select-shaping.ts';
import type { QueryTail, SetStatement } from '../parser/ast.ts';
import { hashKey, rowKey } from '../values/values.ts';
import type { HashKey, SqlRow } from '../values/values.ts';
import { setColumn, setPromoter } from './set-column.ts';
import { measureRows, profiled } from '../runtime/profile.ts';
import { valueBytes, workingMemory } from '../runtime/working-memory.ts';

const setOperators = {
  union: 'Union',
  intersect: 'Intersect',
  except: 'Except',
};
const setEntryBytes = 40;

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
  yield* transformBatches(inputBatches(input, signal), function* (batch) {
    for (const row of batch) {
      yield requireValue(row[0], 'Missing set value');
    }
  });
}

interface SetReader<Input> {
  readonly batches: (input: Relation, signal?: AbortSignal) =>
    AsyncIterable<Iterable<Input, unknown, unknown>, unknown, unknown>;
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
  return async function* (signal?: AbortSignal):
    AsyncGenerator<RowBatch, void, unknown> {
    const read = (input: Relation, accepts?: (key: HashKey) => boolean) =>
      transformBatches(batches(input, signal), function* (batch) {
        for (const item of batch) {
          signal?.throwIfAborted();
          const value = promote(item);
          if (!accepts || accepts(keyOf(value))) {
            yield rowOf(value);
          }
        }
      });
    const indexRight = async (add: (key: HashKey) => void) => {
      for await (const batch of batches(right, signal)) {
        for (const value of batch) {
          signal?.throwIfAborted();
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
          if (keys.has(key)) {
            return false;
          }
          memory?.value(key, setEntryBytes);
          keys.add(key);
          return true;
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
  const columns = left.columns.map((column, index) =>
    setColumn(column, requireValue(right.columns[index], 'Missing set column')),
  );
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
  return profiled({
    columns,
    estimatedRows: estimateSetRows(
      operation,
      left.estimatedRows,
      right.estimatedRows,
    ),
    plan: {
      operator: setOperators[operation],
      detail: all ? 'ALL' : 'DISTINCT',
      inputs: [left.plan, right.plan],
    },
    rows: (signal) => flattenBatches(batches(signal)),
    batches,
  });
}

export function orderQuery(
  { orderBy, limit }: QueryTail,
  input: Relation,
  parameters: SqlRow,
): Relation {
  const order: OrderKey[] = (orderBy ?? []).map((item) => {
    const { by } = item;
    let position = -1;
    if (by.type === 'integer') {
      position = Number(by.value) - 1;
    } else if (by.type === 'ref' && !by.table) {
      position = columnIndex(input.columns, by);
    }
    if (position < 0 || position >= input.columns.length) {
      throw invalidArgument(
        'ORDER BY requires an output column name or position',
      );
    }
    return orderKey(item, (row) =>
      requireValue(row[position], 'Missing ORDER BY value'),
    );
  });
  const context = { columns: [], parameters };
  const skip = queryBound(limit?.offset, context, 0);
  const take = queryBound(limit?.limit, context, Infinity);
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
      async function* limitedRows() {
        if (!take) {
          return;
        }
        let index = 0;
        for await (const row of rows) {
          if (index++ < skip) {
            continue;
          }
          yield row;
          if (index - skip === take) {
            return;
          }
        }
      }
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
      return limitStep ? measureRows(limitStep, limitedRows(), signal) : rows;
    },
  };
}
