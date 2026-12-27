import { joinModes } from './join-type.ts';
import type { RuntimeFilters } from '../../query-plan/plan.ts';
import { hasJoinBudget } from '../../runtime/query-limits.ts';
import type { SqlRow } from '../../values/values.ts';
import type { JoinExecutionPlan } from './join-execution.ts';

export function partitionJoin(
  plan: JoinExecutionPlan, signal?: AbortSignal, filter?: RuntimeFilters,
) {
  const { left, right, keys } = plan;
  if (!left.joinInput || !right.joinInput || !keys.length ||
      left.plan.operator !== 'Scan' || right.plan.operator !== 'Scan' ||
      plan.predicates.length || plan.leftKeyExpressions?.length ||
      plan.rightKeyExpressions?.length || plan.keyNullsMatch?.some(Boolean) ||
      plan.coercions?.some(Boolean) || plan.named || filter?.length ||
      hasJoinBudget(signal)) {
    return;
  }
  const a = left.joinInput(plan.leftKeys, signal);
  const b = right.joinInput(plan.rightKeys, signal);
  if (!a || !b) {return;}
  const rows: AsyncIterable<SqlRow, unknown, unknown> | undefined =
    a.join(b, joinModes[plan.type], signal);
  return rows && projectRows(rows, plan.project);
}

async function* projectRows(
  rows: AsyncIterable<SqlRow, unknown, unknown>,
  project: (row: SqlRow) => SqlRow,
): AsyncGenerator<SqlRow, void, unknown> {
  for await (const row of rows) {
    yield project(row);
  }
}
