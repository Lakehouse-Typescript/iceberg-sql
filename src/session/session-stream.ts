import {
  streamResultBatches, type ResultBatchOptions,
} from 'spark-typescript/execution';
import type { Relation } from '../query-plan/plan.ts';
import type { ResolvedSqlLimits } from '../runtime/limits.ts';
import {
  checkCollectedRows, checkResultRows,
} from '../runtime/query-limits.ts';
import { memoryEstimateBytes } from '../runtime/memory-estimates.ts';
import { executionSignal, workingMemory } from '../runtime/working-memory.ts';
import { invalidArgument, SqlError } from '../shared/errors.ts';
import { disposeLinkedAbortSignal } from '../shared/linked-abort-signal.ts';
import type {
  IcebergColumn, SqlColumnBatch,
} from '../table-source/source.ts';
import type { SqlRow, SqlValue } from '../values/values.ts';
import { abortableRows } from './session-relations.ts';
import type {
  QueryExecutionOptions, QueryPreview, QueryStream,
} from './session.ts';

export interface QueryBatchOptions
  extends QueryExecutionOptions, ResultBatchOptions {}

export interface QueryBatchStream {
  readonly columns: readonly IcebergColumn[];
  /** Each batch is borrowed until the next read unless copy is true. */
  readonly batches: AsyncGenerator<SqlColumnBatch, void, unknown>;
}

export interface OpenedQueryStream {
  readonly columns: readonly IcebergColumn[];
  readonly relation: Relation;
  readonly resultLimit: number | undefined;
  rows(signal?: AbortSignal): AsyncIterable<SqlRow, unknown, unknown>;
}

export function openResult(
  relation: Relation, resultLimit?: number,
): OpenedQueryStream {
  return {
    columns: relation.columns,
    relation,
    resultLimit,
    rows(signal) {
      const rows = relation.rows(signal);
      return signal || resultLimit !== undefined
        ? abortableRows(rows, signal, resultLimit)
        : rows;
    },
  };
}

export async function* releaseExecutionSignalOnCompletion<T>(
  rows: (signal?: AbortSignal) => AsyncIterable<T, unknown, unknown>,
  parentSignal: AbortSignal | undefined,
  limits: ResolvedSqlLimits,
): AsyncGenerator<T, void, unknown> {
  const signal = executionSignal(parentSignal, limits);
  try {
    for await (const row of rows(signal)) {
      yield row;
    }
  } finally {
    disposeLinkedAbortSignal(signal);
  }
}

export async function collectRows(
  opened: OpenedQueryStream,
  signal: AbortSignal,
  maxCollectedRows: number | undefined,
  previewLimit?: number,
): Promise<QueryPreview> {
  const memory = workingMemory(signal)?.reserve('Result');
  const rows: SqlRow[] = [];
  try {
    let truncated = false;
    for await (const row of opened.rows(signal)) {
      if (rows.length === previewLimit) {
        truncated = true;
        break;
      }
      checkCollectedRows(maxCollectedRows, rows.length + 1);
      memory?.row(row, memoryEstimateBytes.rowReference);
      rows.push(row);
    }
    signal.throwIfAborted();
    return { columns: opened.columns, rows, truncated };
  } finally {
    memory?.release();
  }
}

export async function readScalar(
  { columns, rows }: QueryStream,
): Promise<SqlValue> {
  if (columns.length !== 1) {
    await rows.return();
    throw new SqlError(
      'CARDINALITY_VIOLATION', 'Expected exactly one result column',
    );
  }
  const first = await rows.next();
  if (!first.done && (await rows.next()).done && first.value[0] !== undefined) {
    return first.value[0];
  }
  await rows.return();
  throw new SqlError(
    'CARDINALITY_VIOLATION', 'Expected exactly one result row',
  );
}

export function batchStream(
  { relation, columns, resultLimit }: OpenedQueryStream,
  options: QueryBatchOptions,
  limits: ResolvedSqlLimits,
): QueryBatchStream {
  const { batchSize = 4096, copy = false } = options;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw invalidArgument('batchSize must be a positive safe integer');
  }
  const read = relation.columnBatches?.bind(relation);
  return {
    columns,
    batches: releaseExecutionSignalOnCompletion(
      signal => streamResultBatches<SqlValue>({
        width: columns.length,
        columns: read && (() => read(signal)),
        rows: () => relation.rows(signal),
        memory: workingMemory(signal),
        limit: resultLimit,
        exceeded: actual => checkResultRows(resultLimit, actual),
      }, { batchSize, copy }, signal),
      options.signal, limits,
    ),
  };
}
