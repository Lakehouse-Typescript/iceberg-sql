import {
  countProbedColumns, sumJoinedIntegerColumns, type ColumnarBatch,
} from 'spark-typescript/execution';
import { withJoinedCountIndex } from 'spark-typescript/execution/spill';
import { spillPolicy } from '../../runtime/sqlite-spill.ts';
import type { ReadCount, Relation } from '../../query-plan/plan.ts';
import { requireValue } from '../../shared/require-value.ts';
import {
  automaticJoinSpill, joinSpillLimit, workingMemory,
} from '../../runtime/working-memory.ts';
import { SqlLimitError } from '../../runtime/limits.ts';
import { exactInteger, isDecimal, type SqlValue } from '../../values/values.ts';
import { hasJoinBudget, hasScanBudget } from '../../runtime/query-limits.ts';
import type { JoinExecutionPlan } from './join-execution.ts';
import { compileJoinColumnKey, joinColumn } from './join-keys.ts';

function countKey(input: Relation, keys: readonly number[]) {
  const read = compileJoinColumnKey(input, keys);
  return ({ vectors }: ColumnarBatch<SqlValue>,
    row: number) => read(vectors, row);
}

function withJoinCounts<R>(
  build: Relation, keys: readonly number[], signal: AbortSignal | undefined,
  use: (counts: Pick<ReadonlyMap<string | number | bigint,
    number | bigint>, 'get'>) => Promise<R>,
): Promise<R> {
  const scan = requireValue(build.columnBatches, 'Missing build columns');
  return withJoinedCountIndex(
    () => scan.call(build, signal),
    countKey(build, keys),
    {
      memory: workingMemory(signal)?.reserve('HashJoinCount'),
      policy: spillPolicy,
      signal,
      canSpill: error => automaticJoinSpill(signal) &&
        error instanceof SqlLimitError &&
        error.limitName === 'maxWorkingMemoryBytes',
    },
    use,
  );
}

export function countEquiJoin(plan: JoinExecutionPlan): ReadCount | undefined {
  if (
    plan.type !== 'INNER JOIN' || !plan.keys.length ||
    plan.predicates.length || plan.named || plan.leftKeyExpressions ||
    plan.coercions?.some(Boolean) || plan.keyNullsMatch?.some(Boolean) ||
    !plan.left.columnBatches || !plan.right.columnBatches
  ) {return;}
  for (const [left, right] of plan.keys) {
    const type = joinColumn(plan.left.columns, left).type;
    if (!['integer', 'bigint', 'string', 'decimal'].includes(type) ||
        type !== joinColumn(plan.right.columns, right).type) {return;}
  }
  const build = plan.defaultBuildRight ? plan.right : plan.left;
  const probe = plan.defaultBuildRight ? plan.left : plan.right;
  const buildKeys = plan.defaultBuildRight ? plan.rightKeys : plan.leftKeys;
  const probeKeys = plan.defaultBuildRight ? plan.leftKeys : plan.rightKeys;
  return async (signal) => {
    const scan = requireValue(probe.columnBatches, 'Missing probe columns');
    return withJoinCounts(build, buildKeys, signal, counts =>
      countProbedColumns(scan.call(probe, signal),
        countKey(probe, probeKeys), counts, signal));
  };
}

/** Reduce a numeric column using the opposite side's counts. */
export function numericJoinTotals(plan: JoinExecutionPlan) {
  if (!countEquiJoin(plan)) {return;}
  const leftWidth = plan.left.columns.length;
  return async (slot: number, signal?: AbortSignal, decimal?: {
    scale: number; maxAbsoluteSum: bigint;
  }) => {
    if (signal && hasScanBudget(signal)) {return;}
    if (joinSpillLimit(signal) !== undefined && !automaticJoinSpill(signal)) {
      return;
    }
    if (hasJoinBudget(signal)) {return;}
    const inputSlot = plan.kept?.[slot] ?? slot;
    const left = inputSlot < leftWidth;
    const valueSlot = left ? inputSlot : inputSlot - leftWidth;
    const build = left ? plan.right : plan.left;
    const probe = left ? plan.left : plan.right;
    const buildKeys = left ? plan.rightKeys : plan.leftKeys;
    const probeKeys = left ? plan.leftKeys : plan.rightKeys;
    try {
      const scan = requireValue(probe.columnBatches, 'Missing probe columns');
      return await withJoinCounts(build, buildKeys, signal, counts =>
        sumJoinedIntegerColumns(
          scan.call(probe, signal),
          countKey(probe, probeKeys),
          counts,
          ({ vectors }, row) => {
            const vector = requireValue(vectors[valueSlot],
              'Missing sum vector');
            if (decimal && probe.exposesDecimalCoefficients &&
              vector.decimalCoefficient) {
              return vector.decimalCoefficient(row);
            }
            const value = vector.get(row);
            if (value === null) {return null;}
            if (!decimal) {return exactInteger(value);}
            if (!isDecimal(value) || value.scale > decimal.scale) {
              return undefined;
            }
            if (value.scale === decimal.scale) {return value.coefficient;}
            return value.coefficient * 10n ** BigInt(
              decimal.scale - value.scale
            );
          },
          decimal?.maxAbsoluteSum ?? (1n << 63n) - 1n,
          signal,
        ));
    } catch (error) {
      if (automaticJoinSpill(signal) && error instanceof SqlLimitError &&
          error.limitName === 'maxWorkingMemoryBytes') {return;}
      throw error;
    }
  };
}
