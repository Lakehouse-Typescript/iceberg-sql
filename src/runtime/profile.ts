import {
  analyzePlan as analyze, measureRows, measureBatches,
  type AnalyzedPlanStep,
} from 'spark-typescript/execution';
import type { PlanStep, Relation } from '../query-plan/plan.ts';
import type { Column, SqlColumnBatch } from '../table-source/source.ts';
import type { SqlRow } from '../values/values.ts';
import { inheritWorkingMemory } from './working-memory.ts';
import {
  checkResultRows, inheritJoinBudget, inheritScanBudget,
} from './query-limits.ts';

export {
  inheritProfile, measureRows, measureBatches, measureWork, scanTelemetry,
  measurePartitionScan, profileRepeatedPlan, type AnalyzedPlanStep,
} from 'spark-typescript/execution';

export function profiled(relation: Relation): Relation {
  const { batches, plan } = relation;
  return {
    ...relation,
    rows: (signal, filter) =>
      measureRows(plan, relation.rows(signal, filter), signal),
    ...(batches && {
      batches: (signal, filter) =>
        measureBatches(plan, batches.call(relation, signal, filter), signal),
    }),
  };
}

export function measureColumnBatches(
  plan: PlanStep | undefined,
  batches: AsyncIterable<SqlColumnBatch, unknown, unknown>,
  signal?: AbortSignal,
): AsyncIterable<SqlColumnBatch, unknown, unknown> {
  return plan
    ? measureRows(plan, batches, signal, ({ rowCount }) => BigInt(rowCount))
    : batches;
}

export async function analyzePlan(
  relation: Relation,
  signal?: AbortSignal,
  planningMs?: number,
  maxResultRows?: number,
): Promise<AnalyzedPlanStep> {
  return analyze(relation, {
    inherit(scoped, parent) {
      inheritScanBudget(scoped, parent);
      inheritJoinBudget(scoped, parent);
      return inheritWorkingMemory(scoped, parent);
    },
    checkResultRows,
  }, signal, planningMs, maxResultRows);
}

const analyzedColumns: readonly Column[] = [
  { name: 'depth', type: 'integer' },
  { name: 'operator', type: 'string' },
  { name: 'detail', type: 'string' },
  { name: 'elapsed_ms', type: 'double' },
  { name: 'output_rows', type: 'bigint' },
  { name: 'loops', type: 'bigint' },
  { name: 'files_read', type: 'bigint' },
  { name: 'files_pruned', type: 'bigint' },
  { name: 'bytes_read', type: 'bigint' },
  { name: 'peak_working_memory_bytes', type: 'bigint' },
  { name: 'planning_ms', type: 'double' },
  { name: 'execution_ms', type: 'double' },
  { name: 'first_row_ms', type: 'double' },
  { name: 'storage_paths_read', type: 'bigint' },
];

function* explainRows(
  plan: AnalyzedPlanStep,
  depth = 0,
): Generator<SqlRow, void, unknown> {
  yield [
    depth,
    plan.operator,
    plan.detail ?? null,
    plan.elapsedMs,
    plan.outputRows,
    plan.loops,
    plan.filesRead ?? null,
    plan.filesPruned ?? null,
    plan.bytesRead ?? null,
    plan.peakWorkingMemoryBytes === undefined
      ? null : BigInt(plan.peakWorkingMemoryBytes),
    plan.planningMs ?? null,
    plan.executionMs ?? null,
    plan.firstRowMs ?? null,
    plan.storagePathsRead ?? null,
  ];
  for (const input of plan.inputs ?? []) {
    yield* explainRows(input, depth + 1);
  }
}

export function analyzeRelation(
  relation: Relation,
  planningMs?: number,
  maxResultRows?: number,
): Relation {
  return {
    columns: analyzedColumns,
    plan: { operator: 'ExplainAnalyze', inputs: [relation.plan] },
    async *rows(signal) {
      yield* explainRows(
        await analyzePlan(relation, signal, planningMs, maxResultRows),
      );
    },
  };
}
