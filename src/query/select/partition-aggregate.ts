import { openAggregateSpill } from 'spark-typescript/execution/spill';
import { spillPolicy } from '../../runtime/sqlite-spill.ts';
import { SqlLimitError } from '../../runtime/limits.ts';
import { mergePartitionGroups } from 'spark-typescript/execution';
import type {
  PartitionAggregation, PartitionGroup,
} from 'spark-typescript/execution';
import { signed64Bits } from '../../values/constants.ts';
import type { ExprCall } from '../../parser/ast.ts';
import { columnAccess } from '../../expression/expression.ts';
import { signedInteger, type SqlRow } from '../../values/values.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import {
  aggregateSpillLimit, workingMemory, automaticAggregateSpill,
} from '../../runtime/working-memory.ts';
import type { PreparedSelect } from './select-planner.ts';
import { partitionPredicate } from './partition-predicate.ts';
import { partitionIntegerExpression } from './partition-integer-expression.ts';

export function partitionExecutor(selection: PreparedSelect) {
  const { aggregation, source, context } = selection;
  if (!aggregation) {return;}
  const plan = bindPartitionAggregation(selection, aggregation.uniqueCalls);
  if (!plan) {return;}
  return (signal?: AbortSignal) => {
    if (aggregateSpillLimit(signal) !== undefined &&
        !automaticAggregateSpill(signal)) {
      return;
    }
    const parts = source.aggregatePartitions?.(plan, signal);
    return parts && mergeGroups(plan, context.columns.length, parts, signal);
  };
}

function bindPartitionAggregation(
  selection: PreparedSelect, aggregates: readonly ExprCall[],
): PartitionAggregation | undefined {
  const { source, grouping, statement, residual, subqueries, context } =
    selection;
  if (!source.aggregatePartitions || source.plan.operator !== 'Scan' ||
      (statement.where
        ? !source.supportsPartitionFilter : residual.length > 0) ||
      subqueries.size || grouping.sets ||
      !aggregates.length) {
    return;
  }
  const predicate = statement.where &&
    partitionPredicate(statement.where, context);
  if (statement.where && !predicate) {return;}
  const keys: number[] = [];
  for (const key of grouping.keys) {
    if (key.type !== 'ref') {return;}
    const access = columnAccess(context.columns, key);
    if (access.path.length) {return;}
    keys.push(access.index);
  }
  const calls: PartitionAggregation['calls'][number][] = [];
  for (const call of aggregates) {
    const op = call.function.name;
    const arg = call.args[0];
    if ((op !== 'count' && op !== 'sum' && op !== 'avg') ||
        call.distinct || call.ignoreNulls !== undefined ||
        call.args.length !== 1 || !arg) {return;}
    const filter = call.filter && partitionPredicate(call.filter, context);
    if (call.filter && !filter) {return;}
    if (op === 'count' && arg.type === 'ref' &&
      arg.name === '*' && !arg.table) {
      calls.push({ op, slot: null, ...(filter && { filter }) });
    } else if (arg.type !== 'ref') {
      const expression = partitionIntegerExpression(arg, context);
      if (!expression) {return;}
      calls.push({ op, slot: null, expression, ...(filter && { filter }) });
    } else {
      const access = columnAccess(context.columns, arg);
      if (access.path.length) {return;}
      calls.push({ op, slot: access.index, ...(filter && { filter }) });
    }
  }
  return { keys, calls, ...(predicate && { filter: predicate }) };
}

async function* mergeGroups(
  plan: PartitionAggregation, width: number,
  parts: AsyncIterable<PartitionGroup, unknown, unknown>,
  signal?: AbortSignal,
): AsyncGenerator<SqlRow, void, unknown> {
  const memory = workingMemory(signal)?.reserve('Aggregate');
  try {
    yield* mergePartitionGroups(
      plan, width, parts, value => signedInteger(value, signed64Bits),
      keys => memory?.row(keys, memoryEstimateBytes.aggregateGroupRow +
        plan.calls.length * memoryEstimateBytes.aggregateState), signal,
      automaticAggregateSpill(signal) &&
        aggregateSpillLimit(signal) !== undefined ? {
        open() {
          const store = openAggregateSpill(spillPolicy, signal);
          return {
            add: (key, keys, states) => store.add(key,
              keys, undefined, undefined, states),
            finish: () => store.finish(),
            rows: () => store.rows(),
            close: () => store.close(),
          };
        },
        isMemoryLimit: error => error instanceof SqlLimitError &&
          error.limitName === 'maxWorkingMemoryBytes',
        releaseMemory: () => memory?.release(),
      } : undefined,
    );
  } finally {
    memory?.release();
  }
}
