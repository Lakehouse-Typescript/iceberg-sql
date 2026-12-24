import {
  createGrouping, type AggregateGroup, type AggregateOperations,
  type GroupPreparation,
} from 'spark-typescript/execution/spill';
import { columnAccess } from '../../expression/expression.ts';
import type {
  Evaluate, ExpressionContext,
} from '../../expression/expression.ts';
import type { RowBatch } from '../../query-plan/plan.ts';
import { SqlLimitError } from '../../runtime/limits.ts';
import { spillPolicy } from '../../runtime/sqlite-spill.ts';
import {
  aggregateSpillLimit, automaticAggregateSpill,
} from '../../runtime/working-memory.ts';
import { hashKey, keyPart, rowKey } from '../../values/values.ts';
import type { SqlRow, SqlType, SqlValue } from '../../values/values.ts';
import type { Accumulator } from './aggregate-specification.ts';
import type { GroupingPlan } from './grouping.ts';

export type Group = AggregateGroup<SqlValue, Accumulator>;
export type GroupOperations = AggregateOperations<SqlValue, Accumulator>;
export type SpillPreparation = GroupPreparation<SqlValue>;

const runtime = createGrouping<SqlValue, Accumulator>({
  spill: spillPolicy,
  forceSpill: (signal) => aggregateSpillLimit(signal) !== undefined &&
    !automaticAggregateSpill(signal),
  isMemoryLimit: (error) => error instanceof SqlLimitError &&
    error.limitName === 'maxWorkingMemoryBytes',
  hashKey, keyPart, rowKey,
  restore: (states) => states,
  nullValue: null,
  mask: (value) => value,
  stringKey: (value) => value,
});

export const { executeAutomaticGroups } = runtime;

export function executeGroupingSets(
  grouping: GroupingPlan,
  sets: NonNullable<GroupingPlan['sets']>,
  keys: readonly Evaluate[],
  context: ExpressionContext,
  operations: GroupOperations,
  input: AsyncIterable<SqlRow, unknown, unknown>,
  signal?: AbortSignal,
  preparation?: SpillPreparation,
): AsyncGenerator<SqlRow, void, unknown> {
  const sourceSlots = grouping.keys.map((expr) => {
    if (expr.type !== 'ref') {
      return undefined;
    }
    const { index, path } = columnAccess(context.columns, expr);
    return path.length ? undefined : index;
  });
  return runtime.executeGroupingSets(
    sourceSlots, grouping.visibleKeyCount, sets, keys,
    operations, input, signal, preparation,
  );
}

export function executeRowAggregates(
  keys: readonly Evaluate[],
  operations: GroupOperations,
  input: AsyncIterable<SqlRow, unknown, unknown>,
  signal?: AbortSignal,
  batches?: AsyncIterable<RowBatch, unknown, unknown>,
  keyTypes?: readonly SqlType[],
  preparation?: SpillPreparation,
): AsyncGenerator<SqlRow, void, unknown> {
  return runtime.executeRowAggregates(
    keys, operations, input, signal, batches,
    keyTypes?.map((type) => type === 'string'), preparation,
  );
}
