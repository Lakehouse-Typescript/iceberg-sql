import { subqueryMemory } from '../../runtime/working-memory.ts';
import { SqlError } from '../../shared/errors.ts';
import type { Evaluate } from '../../expression/expression.ts';
import { flattenBatches } from '../../query-plan/plan.ts';
import type { Relation } from '../../query-plan/plan.ts';
import { requireValue } from '../../shared/require-value.ts';
import type { BoundSubquery, SubqueryKind } from './subquery-types.ts';
import type {
  Batches,
  CorrelatedExecution,
  RowKeys,
} from './subquery-bind-types.ts';
import {
  compare, equal, promoteValue, rowKey, truth,
} from '../../values/values.ts';
import type {
  ComparisonCoercion,
  HashKey,
  SqlRow,
  SqlValue,
} from '../../values/values.ts';
import {
  cooperativeYield,
  cooperativeYieldDue,
} from '../../runtime/cooperative.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';

type Comparison = (left: SqlValue, right: SqlValue) => boolean | null;

interface CandidateState {
  result: SqlValue;
  found: boolean;
  probe: SqlValue;
  unknown: boolean;
  emitted: number;
}

function isSetComparison(kind: SubqueryKind): boolean {
  return kind === 'IN' || kind === 'NOT IN' || kind === 'ALL' ||
    kind === 'ANY';
}

export function comparisonFor(
  comparison: ComparisonCoercion | undefined,
  operator: CorrelatedExecution['comparisonOperator'],
): Comparison {
  const op = operator ?? '=';
  return (rawLeft, rawRight) => {
    if (rawLeft === null || rawRight === null) {
      return null;
    }
    const left = comparison === undefined
      ? rawLeft
      : requireValue(promoteValue(rawLeft, comparison), 'Missing value');
    const right = comparison === undefined
      ? rawRight
      : requireValue(promoteValue(rawRight, comparison), 'Missing value');
    if (op === '=') {return equal(left, right);}
    if (op === '!=') {return !equal(left, right);}
    const order = compare(left, right);
    switch (op) {
      case '<': return order < 0;
      case '<=': return order <= 0;
      case '>': return order > 0;
      case '>=': return order >= 0;
    }
  };
}

async function collectCandidates(
  execution: CorrelatedExecution,
  batches: Batches,
  keys: RowKeys,
  signal?: AbortSignal,
): Promise<Map<HashKey, SqlRow[]>> {
  const groups = new Map<HashKey, SqlRow[]>();
  const memory = subqueryMemory(signal, 'Correlated subquery');
  for await (const row of flattenBatches(batches, signal)) {
    const key = keys.inner(row);
    if (key === null) {
      continue;
    }
    let candidates = groups.get(key);
    if (!candidates) {
      candidates = [];
      memory?.value(key, memoryEstimateBytes.correlatedGroupKey);
      groups.set(key, candidates);
    }
    if (
      execution.havingSlot !== undefined &&
      row[execution.havingSlot] !== true
    ) {
      continue;
    }
    const values = row.slice(execution.keyCount);
    memory?.row(values, memoryEstimateBytes.rowReference);
    candidates.push(values);
  }
  return groups;
}

function emptyAggregateResult(
  execution: CorrelatedExecution,
  relation: Relation,
  row: SqlRow,
  operand: Evaluate | undefined,
  hasCandidates: boolean,
  matches: Comparison,
): { handled: boolean; value: SqlValue } {
  const needsEmpty = !hasCandidates && execution.hasAggregate &&
    execution.emptyGroup && execution.offset === 0 && execution.limit > 0;
  if (!needsEmpty) {
    return { handled: false, value: null };
  }
  const empty = relation.emptyAggregate?.(
    execution.outerKeys.map((evaluate) => evaluate(row)),
  );
  const passes = execution.havingSlot === undefined ||
    empty?.[execution.havingSlot] === true;
  if (!passes) {
    return { handled: false, value: null };
  }
  const value = empty?.[execution.keyCount] ?? null;
  if (isSetComparison(execution.kind)) {
    const probe = requireValue(operand, 'Missing subquery operand')(row);
    const match = matches(probe, value);
    if (execution.kind === 'ALL' || execution.kind === 'ANY') {
      return { handled: true, value: match };
    }
    return {
      handled: true,
      value: match === null ? null : match !== (execution.kind === 'NOT IN'),
    };
  }
  return {
    handled: true,
    value: execution.kind === 'exists' ? true : value,
  };
}

function predicatesPass(
  predicate: readonly Evaluate[],
  values: SqlRow,
): boolean {
  return predicate.every((test) => truth(test(values)) === true);
}

function distinctKey(
  candidate: SqlRow,
  values: SqlRow,
  resultWidth: number,
  project: Evaluate | undefined,
): string {
  return rowKey(
    project ? [project(values)] : candidate.slice(0, resultWidth),
  );
}

function processCandidate(
  execution: CorrelatedExecution,
  candidate: SqlRow,
  values: SqlRow,
  row: SqlRow,
  operand: Evaluate | undefined,
  state: CandidateState,
  matches: Comparison,
): SqlValue | undefined {
  if (execution.kind === 'exists') {
    return true;
  }
  const value = execution.project
    ? execution.project(values)
    : requireValue(candidate[0], 'Missing subquery value');
  if (isSetComparison(execution.kind)) {
    if (!state.found) {
      state.probe = requireValue(operand, 'Missing subquery operand')(row);
    }
    const match = matches(state.probe, value);
    if (execution.kind === 'ANY') {
      if (match === true) {return true;}
      state.unknown ||= match === null;
    } else if (execution.kind === 'ALL') {
      if (match === false) {return false;}
      state.unknown ||= match === null;
    } else {
      if (match === true) {
        return execution.kind !== 'NOT IN';
      }
      state.unknown ||= match === null;
    }
  } else {
    if (state.found) {
      throw new SqlError(
        'CARDINALITY_VIOLATION',
        'Scalar subquery returned more than one row',
      );
    }
    state.result = value;
  }
  state.found = true;
}

async function evaluateCandidates(
  execution: CorrelatedExecution,
  relation: Relation,
  keys: RowKeys,
  groups: ReadonlyMap<HashKey, readonly SqlRow[]>,
  row: SqlRow,
  operand: Evaluate | undefined,
  signal?: AbortSignal,
): Promise<SqlValue> {
  const key = keys.outer(row);
  const candidates = key === null ? undefined : groups.get(key);
  const matches = comparisonFor(
    execution.comparison, execution.comparisonOperator,
  );
  const empty = emptyAggregateResult(
    execution, relation, row, operand, candidates !== undefined, matches,
  );
  if (empty.handled) {
    return empty.value;
  }
  const outer = execution.predicate.length
    ? row.slice(0, execution.outerWidth)
    : [];
  const state: CandidateState = {
    result: null,
    found: false,
    probe: null,
    unknown: false,
    emitted: 0,
  };
  let work = 0;
  let skipped = 0;
  const distinct = execution.distinct ? new Set<string>() : undefined;
  for (const candidate of candidates ?? []) {
    if (state.emitted >= execution.limit) {
      break;
    }
    if (cooperativeYieldDue(signal, ++work)) {
      await cooperativeYield(signal);
    }
    const values = execution.predicate.length
      ? [...outer, ...candidate]
      : candidate;
    if (!predicatesPass(execution.predicate, values)) {
      continue;
    }
    if (distinct) {
      const id = distinctKey(
        candidate, values, execution.resultWidth, execution.project,
      );
      if (distinct.has(id)) {
        continue;
      }
      distinct.add(id);
    }
    if (skipped < execution.offset) {
      skipped++;
      continue;
    }
    state.emitted++;
    const result = processCandidate(
      execution, candidate, values, row, operand, state, matches,
    );
    if (result !== undefined) {
      return result;
    }
  }
  if (execution.kind === 'ALL' || execution.kind === 'ANY') {
    return state.unknown ? null : execution.kind === 'ALL';
  }
  if (isSetComparison(execution.kind)) {
    return state.unknown ? null : execution.kind === 'NOT IN';
  }
  return execution.kind === 'exists' ? false : state.result;
}

export async function bindCandidates(
  execution: CorrelatedExecution,
  relation: Relation,
  batches: Batches,
  keys: RowKeys,
  signal?: AbortSignal,
): Promise<BoundSubquery> {
  const groups = await collectCandidates(execution, batches, keys, signal);
  return (row, operand) =>
    evaluateCandidates(
      execution, relation, keys, groups, row, operand, signal,
    );
}
