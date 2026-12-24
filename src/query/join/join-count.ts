import type { Expr } from '../../parser/ast.ts';
import {
  compileColumnExpression, compilePredicate,
} from '../../expression/expression.ts';
import { SqlError } from '../../shared/errors.ts';
import { batchesFor } from '../../query-plan/plan.ts';
import type { CountedRow, Relation, RowBatch } from '../../query-plan/plan.ts';
import { hashKey, truth } from '../../values/values.ts';
import type { HashKey, SqlRow } from '../../values/values.ts';
import { groupedCountWorker } from './grouped-count.ts';
import type { GroupedCountInput, GroupedCounts } from './grouped-count.ts';
import { usesOnly } from './join-predicates.ts';
import { joinColumn, joinValue } from './join-keys.ts';
import { requireValue } from '../../shared/require-value.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import {
  joinSpillLimit, workingMemory,
} from '../../runtime/working-memory.ts';
import { addJoinedCount, countJoinColumns } from 'spark-typescript/execution';

function safeCountCondition(
  expression: Expr,
  columns: Relation['columns'],
  parameters: SqlRow,
  maxStringLength: number | undefined,
): boolean {
  try {
    compilePredicate(expression, { columns, parameters, maxStringLength });
    return true;
  } catch (error) {
    if (error instanceof SqlError) {
      return false;
    }
    throw error;
  }
}

type CountBatches = AsyncIterable<RowBatch<CountedRow>, void, unknown>;

function reserveJoinCountMemory(signal?: AbortSignal) {
  const memory = workingMemory(signal)?.reserve('LeftJoinCount');
  let released = false;
  return {
    memory,
    release() {
      if (!released) {
        released = true;
        memory?.release();
      }
    },
  };
}

function countedRows(
  left: Relation,
  leftKey: number,
  counts: ReadonlyMap<HashKey, number | bigint>,
  signal: AbortSignal | undefined,
  release: () => void,
): CountBatches {
  async function* matchCounts(
    rows: RowBatch,
  ): AsyncGenerator<CountedRow, void, unknown> {
    for await (const row of rows) {
      const key = joinValue(row, leftKey);
      yield {
        row,
        count: key === null ? 0n : BigInt(counts.get(hashKey(key)) ?? 0),
      };
    }
  }
  return (async function* () {
    try {
      const batches = batchesFor(left, signal);
      if (batches) {
        for await (const batch of batches) {
          yield matchCounts(batch);
        }
      } else {
        for await (const row of left.rows(signal)) {
          yield matchCounts([row]);
        }
      }
    } finally {
      release();
    }
  })();
}

async function countLeftJoinFromColumns(
  left: Relation,
  right: Relation,
  leftKey: number,
  rightKey: number,
  column: number,
  conditions: readonly Expr[],
  parameters: SqlRow,
  maxStringLength: number | undefined,
  signal: AbortSignal | undefined,
): Promise<CountBatches | undefined> {
  const { memory, release } = reserveJoinCountMemory(signal);
  try {
    const input = right.columnBatches?.(signal);
    if (!input) {
      release();
      return;
    }
    const tests = conditions.map((expression) =>
      compileColumnExpression(expression, {
        columns: right.columns,
        parameters,
        maxStringLength,
      }),
    );
    const counts = await countJoinColumns(
      input, rightKey, column - left.columns.length, hashKey,
      ({ vectors }) => {
        const cursor = { vectors, index: 0 };
        return (index) => {
          cursor.index = index;
          return tests.every((test) => truth(test(cursor)) === true);
        };
      },
      requireValue, { signal, memory },
    );
    if (!counts) {
      release();
      return;
    }
    return countedRows(left, leftKey, counts, signal, release);
  } catch (error) {
    release();
    throw error;
  }
}

async function countLeftJoinRows(
  left: Relation,
  right: Relation,
  run: NonNullable<Relation['runColumnPartitions']>,
  worker: URL,
  leftKey: number,
  rightKey: number,
  column: number,
  conditions: readonly Expr[],
  parameters: SqlRow,
  maxStringLength: number | undefined,
  signal: AbortSignal | undefined,
): Promise<CountBatches | undefined> {
  const { memory, release } = reserveJoinCountMemory(signal);
  try {
    const input: GroupedCountInput = {
      columns: right.columns,
      key: rightKey,
      value: column - left.columns.length,
      conditions,
      parameters,
      maxStringLength,
    };
    const parts = await run<GroupedCounts | undefined>(worker, input, signal);
    if (!parts?.every((part): part is GroupedCounts => part !== undefined)) {
      release();
      return;
    }
    memory?.adjust((parts.length + 1) * memoryEstimateBytes.container);
    const counts = new Map<HashKey, number | bigint>();
    for (const { keys, counts: rows } of parts) {
      signal?.throwIfAborted();
      memory?.adjust(keys.byteLength + rows.byteLength);
      for (const [index, value] of keys.entries()) {
        const amount = requireValue(rows[index], 'Missing joined row count');
        addJoinedCount(counts, hashKey(value), amount, memory);
      }
    }
    return countedRows(left, leftKey, counts, signal, release);
  } catch (error) {
    release();
    throw error;
  }
}

export function countLeftJoin(
  left: Relation,
  right: Relation,
  [leftKey, rightKey]: [number, number],
  conditions: readonly Expr[],
  parameters: SqlRow,
  maxStringLength?: number,
): Relation['leftJoinCounts'] {
  const worker = groupedCountWorker;
  const run = right.runColumnPartitions?.bind(right);
  if (
    right.plan.operator !== 'Scan' ||
    (!right.columnBatches && !left.batches && !right.runColumnPartitions)
  ) {
    return;
  }
  const keyType = joinColumn(left.columns, leftKey).type;
  if (
    (keyType !== 'integer' && keyType !== 'bigint') ||
    keyType !== joinColumn(right.columns, rightKey).type
  ) {
    return;
  }
  if (
    !conditions.every(
      (expr) =>
        usesOnly(expr, right.columns) &&
        !usesOnly(expr, left.columns) &&
        safeCountCondition(
          expr, right.columns, parameters, maxStringLength,
        ),
    )
  ) {
    return;
  }
  return {
    leftWidth: left.columns.length,
    count(column, signal) {
      if (joinSpillLimit(signal) !== undefined) {
        return Promise.resolve(undefined);
      }
      if (workingMemory(signal) || !worker || !run) {
        return countLeftJoinFromColumns(
          left,
          right,
          leftKey,
          rightKey,
          column,
          conditions,
          parameters,
          maxStringLength,
          signal,
        );
      }
      return countLeftJoinRows(
        left,
        right,
        run,
        worker,
        leftKey,
        rightKey,
        column,
        conditions,
        parameters,
        maxStringLength,
        signal,
      );
    },
  };
}
