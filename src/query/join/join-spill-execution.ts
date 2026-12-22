import type { Evaluate } from '../../expression/expression.ts';
import type { ComparisonCoercion, SqlRow } from '../../values/values.ts';
import {
  cooperativeYield, cooperativeYieldDue,
} from '../../runtime/cooperative.ts';
import { openJoinSpill } from '../../runtime/join-spill.ts';
import { recordJoinComparison } from '../../runtime/query-limits.ts';
import { evaluatedJoinKey, joinKey } from './join-keys.ts';
import { isLeftOnlyJoin } from './join-type.ts';
import type {
  JoinExecutionPlan, JoinInputPlan, JoinMatch,
} from './join-execution.ts';

function keyFor(
  row: SqlRow,
  slots: readonly number[],
  expressions: readonly Evaluate[] | undefined,
  coercions: readonly (ComparisonCoercion | undefined)[] | undefined,
  expressionCoercions: readonly (ComparisonCoercion | undefined)[] | undefined,
  nullsMatch: readonly boolean[] | undefined,
) {
  return expressions
    ? evaluatedJoinKey(row, expressions, expressionCoercions, nullsMatch)
    : joinKey(row, slots, coercions);
}

interface SpillJoin {
  readonly plan: JoinExecutionPlan;
  readonly inputs: JoinInputPlan;
  readonly match: JoinMatch;
  readonly spill: ReturnType<typeof openJoinSpill>;
  readonly signal: AbortSignal | undefined;
  work: number;
}

export interface PreparedJoinSpill {
  readonly spill: ReturnType<typeof openJoinSpill>;
  readonly built: number;
}

function yieldDue(state: SpillJoin) {
  return cooperativeYieldDue(state.signal, ++state.work);
}

async function buildRows(state: SpillJoin) {
  const { plan, inputs, spill, signal } = state;
  let built = 0;
  for await (const row of inputs.build.rows(signal, inputs.buildFilters)) {
    if (yieldDue(state)) {
      await cooperativeYield(signal);
    }
    const key = keyFor(
      row, inputs.buildKeys, inputs.buildKeyExpressions, plan.coercions,
      plan.expressionCoercions, plan.keyNullsMatch,
    );
    if (key !== null || inputs.keepBuild) {
      spill.add(key, row);
      built++;
    }
  }
  spill.seal(inputs.keepBuild);
  return built;
}

async function* matchProbe(state: SpillJoin, row: SqlRow) {
  const { plan, inputs, spill, match, signal } = state;
  const key = keyFor(
    row, inputs.probeKeys, inputs.probeKeyExpressions, plan.coercions,
    plan.expressionCoercions, plan.keyNullsMatch,
  );
  const leftOnly = isLeftOnlyJoin(plan.type);
  let matched: SqlRow | undefined;
  if (key !== null) {
    for (const candidate of spill.candidates(key)) {
      if (yieldDue(state)) {
        await cooperativeYield(signal);
      }
      recordJoinComparison(signal);
      const output = match(row, candidate);
      if (!output) {
        continue;
      }
      matched = output;
      if (inputs.keepBuild) {
        spill.mark(candidate.id);
      }
      if (leftOnly) {
        break;
      }
      yield output;
    }
  }
  if (leftOnly) {
    if (plan.type === 'SEMI JOIN' ? matched : !matched) {
      yield matched ?? plan.project(row);
    }
  } else if (!matched && inputs.keepProbe) {
    const nullBuild = inputs.build.columns.map(() => null);
    yield plan.project(inputs.combine(row, nullBuild));
  }
}

export async function* executeSpilledJoin(
  plan: JoinExecutionPlan,
  inputs: JoinInputPlan,
  match: JoinMatch,
  signal?: AbortSignal,
  prepared?: PreparedJoinSpill,
): AsyncGenerator<SqlRow, void, unknown> {
  const spill = prepared?.spill ?? openJoinSpill(signal);
  const state = { plan, inputs, match, spill, signal, work: 0 };
  try {
    const built = prepared ? prepared.built : await buildRows(state);
    if (prepared) {
      spill.seal(inputs.keepBuild);
    }
    if (built || inputs.keepProbe) {
      for await (const row of inputs.probe.rows(signal, inputs.probeFilters)) {
        if (yieldDue(state)) {
          await cooperativeYield(signal);
        }
        yield* matchProbe(state, row);
      }
    }
    if (inputs.keepBuild) {
      const nullProbe = inputs.probe.columns.map(() => null);
      for (const entry of spill.unmatched()) {
        if (yieldDue(state)) {
          await cooperativeYield(signal);
        }
        yield plan.project(inputs.combine(nullProbe, entry.row));
      }
    }
  } finally {
    spill.close();
  }
}
