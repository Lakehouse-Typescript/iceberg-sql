import {
  executeSpilledJoin as runJoin, type PreparedJoinSpill,
} from 'spark-typescript/execution/spill';
import { spillPolicy } from '../../runtime/sqlite-spill.ts';
import type { SqlValue } from '../../values/values.ts';
import {
  buildKey, probeKey, probeOptions,
} from './join-matching.ts';
import type {
  JoinExecutionPlan, JoinInputPlan, JoinMatch,
} from './join-execution.ts';

export function executeSpilledJoin(
  plan: JoinExecutionPlan,
  inputs: JoinInputPlan,
  match: JoinMatch,
  signal?: AbortSignal,
  prepared?: PreparedJoinSpill<SqlValue>,
) {
  const nullProbe = inputs.probe.columns.map(() => null);
  return runJoin<SqlValue>({
    ...probeOptions(plan, inputs, match),
    policy: spillPolicy,
    countBuildKeys: inputs.countBuildKeys,
    deduplicateBuildKeys: inputs.countBuildKeys &&
      (plan.type === 'SEMI JOIN' || plan.type === 'ANTI JOIN'),
    build: () => inputs.build.rows(signal, inputs.buildFilters),
    probe: () => inputs.probe.rows(signal, inputs.probeFilters),
    buildKey: (row) => buildKey(plan, inputs, row),
    probeKey: (row) => probeKey(plan, inputs, row),
    keepBuild: inputs.keepBuild,
    keepProbe: inputs.keepProbe,
    unmatchedBuild: (row) => plan.project(inputs.combine(nullProbe, row)),
  }, signal, prepared);
}
