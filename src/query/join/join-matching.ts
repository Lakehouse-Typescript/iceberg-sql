import {
  probeColumns, probeRows, probeColumnKeys, type JoinProbe,
} from 'spark-typescript/execution';
import { SqlError } from '../../shared/errors.ts';
import type {
  SqlColumnBatch,
  ColumnVector,
} from '../../table-source/source.ts';
import type { Relation, RowBatch } from '../../query-plan/plan.ts';
import { recordJoinComparison } from '../../runtime/query-limits.ts';
import { requireValue } from '../../shared/require-value.ts';
import {
  hashKey,
  type SqlRow,
  type SqlValue,
} from '../../values/values.ts';
import {
  compileJoinColumnKey, evaluatedJoinKey, joinKey,
} from './join-keys.ts';
import type {
  BuildIndex,
  JoinEntry,
  JoinExecutionPlan,
  JoinInputPlan,
  JoinMatch,
} from './join-execution.ts';

export type ColumnJoinMatch = (
  vectors: readonly ColumnVector[],
  row: number,
  key: SqlValue,
  entry: JoinEntry,
) => SqlRow;

export function columnMatcher(
  plan: JoinExecutionPlan,
  buildRight: boolean,
  probe: Relation,
  probeKey: number | undefined,
  keepBuild: boolean,
): ColumnJoinMatch | undefined {
  if (
    plan.predicates.length ||
    plan.named ||
    plan.type === 'SEMI JOIN' ||
    plan.type === 'ANTI JOIN' ||
    keepBuild ||
    plan.keys.length !== 1 ||
    probeKey === undefined
  ) {
    return;
  }
  const leftWidth = plan.left.columns.length;
  const probeOffset = buildRight ? 0 : leftWidth;
  const retained = plan.kept ?? Array.from(
    { length: leftWidth + plan.right.columns.length },
    (_value, index) => index,
  );
  const keySlots: number[] = [];
  const probeSlots: { index: number; vectorSlot: number }[] = [];
  const buildSlots: { index: number; slot: number }[] = [];
  for (let index = 0; index < retained.length; index++) {
    const slot = requireValue(retained[index], 'Missing projected join slot');
    const probeSlot = slot - probeOffset;
    if (probeSlot >= 0 && probeSlot < probe.columns.length) {
      if (probeSlot === probeKey) {
        keySlots.push(index);
      } else {
        probeSlots.push({ index, vectorSlot: probeSlot });
      }
    } else {
      buildSlots.push({
        index,
        slot: buildRight ? slot - leftWidth : slot,
      });
    }
  }
  return (vectors, row, key, entry) => {
    const result = new Array<SqlValue>(retained.length);
    for (const index of keySlots) {
      result[index] = key;
    }
    for (const { index, vectorSlot } of probeSlots) {
      result[index] = requireValue(
        vectors[vectorSlot], 'Missing projected join vector',
      ).get(row);
    }
    for (const { index, slot } of buildSlots) {
      result[index] = entry.row[slot] ?? null;
    }
    return result;
  };
}

/** Project direct equijoins from probe vectors and the retained build row. */
export function directColumnJoin(
  plan: JoinExecutionPlan, inputs: JoinInputPlan, batch: SqlColumnBatch,
  index: BuildIndex, signal?: AbortSignal,
): RowBatch {
  const { buildRight, probeKeys, keepProbe, keepBuild } = inputs;
  const leftWidth = plan.left.columns.length;
  const probeWidth = inputs.probe.columns.length;
  const offset = buildRight ? 0 : leftWidth;
  const slots = plan.kept ?? Array.from(
    { length: leftWidth + plan.right.columns.length }, (_, i) => i,
  );
  const projection = slots.map(slot => {
    const probeSlot = slot - offset;
    return probeSlot >= 0 && probeSlot < probeWidth
      ? { probe: true, slot: probeSlot }
      : { probe: false, slot: buildRight ? slot - leftWidth : slot };
  });
  return probeColumnKeys(
    batch, index,
    compileJoinColumnKey(inputs.probe, probeKeys, plan.coercions),
    (vectors, row, entry) => {
      const result = new Array<SqlValue>(projection.length);
      for (let i = 0; i < projection.length; i++) {
        const { probe, slot } = requireValue(
          projection[i], 'Missing join projection',
        );
        result[i] = probe
          ? requireValue(vectors[slot],
            'Missing projected join vector').get(row)
          : entry?.row[slot] ?? null;
      }
      return result;
    },
    keepProbe, keepBuild, signal, recordJoinComparison,
  );
}

export function buildKey(
  plan: JoinExecutionPlan, inputs: JoinInputPlan, row: SqlRow,
) {
  return inputs.buildKeyExpressions
    ? evaluatedJoinKey(
        row, inputs.buildKeyExpressions,
        plan.expressionCoercions, plan.keyNullsMatch,
      )
    : joinKey(row, inputs.buildKeys, plan.coercions);
}

export function probeKey(
  plan: JoinExecutionPlan, inputs: JoinInputPlan, row: SqlRow,
) {
  return inputs.probeKeyExpressions
    ? evaluatedJoinKey(
        row, inputs.probeKeyExpressions,
        plan.expressionCoercions, plan.keyNullsMatch,
      )
    : joinKey(row, inputs.probeKeys, plan.coercions);
}

export function probeOptions(
  plan: JoinExecutionPlan, inputs: JoinInputPlan, match: JoinMatch,
): JoinProbe<SqlValue> {
  const nullBuild = inputs.build.columns.map(() => null);
  let mode: JoinProbe<SqlValue>['mode'] = 'pairs';
  if (plan.type === 'SEMI JOIN') {mode = 'semi';}
  if (plan.type === 'ANTI JOIN') {mode = 'anti';}
  return {
    mode,
    project: plan.project,
    match,
    comparison: recordJoinComparison,
    unmatchedProbe: (row) => inputs.keepProbe
      ? plan.project(inputs.combine(row, nullBuild))
      : undefined,
  };
}

export function matchesRows(
  plan: JoinExecutionPlan,
  inputs: JoinInputPlan,
  all: JoinEntry[],
  index: BuildIndex,
  match: JoinMatch,
  signal?: AbortSignal,
) {
  const nested = !inputs.probeKeyExpressions && !plan.keys.length;
  return probeRows<SqlValue>(
    probeOptions(plan, inputs, match),
    (row) => {
      if (nested) {return all;}
      const key = probeKey(plan, inputs, row);
      return key === null ? undefined : index.get(key);
    },
    inputs.probe.reusableRows,
    signal,
  );
}

export function matchColumns(
  slot: number,
  batch: SqlColumnBatch,
  index: BuildIndex,
  match: JoinMatch,
  signal?: AbortSignal,
  columnMatch?: ColumnJoinMatch,
): RowBatch {
  return probeColumns<SqlValue>(
    slot, batch, index, hashKey, match, signal,
    columnMatch, recordJoinComparison,
    () => new SqlError('INTERNAL_ERROR', 'Missing join probe key vector'),
  );
}
