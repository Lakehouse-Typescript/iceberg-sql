import {
  rowBytes, subqueryMemory, valueBytes,
} from '../../runtime/working-memory.ts';
import { SqlError } from '../../shared/errors.ts';
import type { Evaluate } from '../../expression/expression.ts';
import { batchesFor, flattenBatches } from '../../query-plan/plan.ts';
import type { Relation, RowBatch } from '../../query-plan/plan.ts';
import { requireValue } from '../../shared/require-value.ts';
import type { Expr, ExprRef, SelectFromStatement } from '../../parser/ast.ts';
import { outerKeyPredicate } from './subquery-expressions.ts';
import { conjunction } from '../../expression/expression.ts';
import type {
  BoundSubquery,
  PlanQuery,
  SubqueryKind,
} from './subquery-types.ts';
import {
  checkComparable,
  equal,
  hashKey,
  pairHashKey,
  promoteValue,
  rowKey,
  truth,
  valueType,
} from '../../values/values.ts';
import type {
  ComparisonCoercion,
  HashKey,
  SqlRow,
  SqlType,
  SqlValue,
} from '../../values/values.ts';
import {
  cooperativeYield,
  cooperativeYieldDue,
  cooperativeYieldInterval,
  cooperativeYieldsEnabled,
} from '../../runtime/cooperative.ts';
import {
  maxRestrictedRelationRows,
  restrictedKeyEstimateDivisor,
  restrictedRelationEstimateDivisor,
} from './subquery-policy.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';

export interface RestrictedKey {
  readonly field: ExprRef;
  readonly index: number;
  readonly distinct: number;
}

export interface CorrelatedExecution {
  readonly kind: SubqueryKind;
  readonly keyCount: number;
  readonly unknownKeys: readonly boolean[];
  readonly outerKeys: readonly Evaluate[];
  readonly outerWidth: number;
  readonly predicate: readonly Evaluate[];
  readonly project: Evaluate | undefined;
  readonly comparison: ComparisonCoercion | undefined;
  readonly differing: number | undefined;
  readonly hasAggregate: boolean;
  readonly havingSlot: number | undefined;
  readonly restrictedKey: RestrictedKey | undefined;
  readonly original: Relation;
  readonly query: SelectFromStatement;
  readonly filters: readonly Expr[];
  readonly plan: PlanQuery;
}

type Batches = AsyncIterable<RowBatch, unknown, unknown>;
type KeyOf = (row: SqlRow) => HashKey | null;

interface RowKeys {
  readonly singleKey: boolean;
  readonly inner: KeyOf;
  readonly outer: KeyOf;
}

function makeKey(values: SqlRow): HashKey | null {
  if (values.includes(null)) {
    return null;
  }
  const [first, second] = values;
  if (values.length === 1 && first !== undefined) {
    return hashKey(first);
  }
  if (values.length === 2 && first !== undefined && second !== undefined) {
    return pairHashKey(first, second);
  }
  return rowKey(values);
}

function scalarKey(value: SqlValue): HashKey | null {
  return value === null ? null : hashKey(value);
}

function correlationKeys(
  keyCount: number,
  unknownKeys: readonly boolean[],
  outerKeys: readonly Evaluate[],
): RowKeys {
  const keyTypes = unknownKeys.map((unknown) =>
    unknown ? new Set<SqlType>() : undefined,
  );
  const checkTypes = keyTypes.some(Boolean);
  if (keyCount === 1 && !checkTypes) {
    const evaluate = requireValue(outerKeys[0], 'Missing correlation key');
    return {
      singleKey: true,
      inner: (row) => scalarKey(requireValue(row[0], 'Missing inner key')),
      outer: (row) => scalarKey(evaluate(row)),
    };
  }
  return {
    singleKey: false,
    inner(row) {
      const values = row.slice(0, keyCount);
      const key = makeKey(values);
      if (key !== null && checkTypes) {
        values.forEach((value, index) =>
          keyTypes[index]?.add(valueType(value)),
        );
      }
      return key;
    },
    outer(row) {
      const values = outerKeys.map((evaluate) => evaluate(row));
      const key = makeKey(values);
      if (key !== null && checkTypes) {
        values.forEach((value, index) => {
          for (const type of keyTypes[index] ?? []) {
            checkComparable(type, valueType(value));
          }
        });
      }
      return key;
    },
  };
}

async function* singletonBatches(
  input: AsyncIterable<SqlRow, unknown, unknown>,
): AsyncGenerator<RowBatch, void, unknown> {
  for await (const row of input) {
    yield [row];
  }
}

function restrictRelation(
  execution: CorrelatedExecution,
  outerRows: readonly SqlRow[] | undefined,
): Relation {
  const { restrictedKey, original, plan, query, filters } = execution;
  if (!restrictedKey || !outerRows) {
    return original;
  }
  const maximum = Math.min(
    maxRestrictedRelationRows,
    (original.estimatedRows ?? maxRestrictedRelationRows) /
      restrictedRelationEstimateDivisor,
    (restrictedKey.distinct || Infinity) / restrictedKeyEstimateDivisor,
  );
  const evaluate = requireValue(
    execution.outerKeys[restrictedKey.index],
    'Missing restricted key evaluator',
  );
  const push = outerKeyPredicate(
    restrictedKey.field,
    evaluate,
    outerRows,
    maximum,
  );
  return push
    ? plan(
        { ...query, where: conjunction([...filters, push]) },
        execution.hasAggregate,
        true,
      )
    : original;
}

async function bindExists(
  relation: Relation,
  batches: Batches,
  keys: RowKeys,
  signal: AbortSignal | undefined,
): Promise<BoundSubquery> {
  const groups = new Set<HashKey>();
  const memory = subqueryMemory(signal, 'Correlated EXISTS');
  const addKey = (key: HashKey | null) => {
    if (key !== null && !groups.has(key)) {
      memory?.value(key, memoryEstimateBytes.mapEntryKey);
      groups.add(key);
    }
  };
  if (keys.singleKey && relation.columnBatches) {
    let count = 0;
    for await (const { rowCount, vectors } of relation.columnBatches(
      signal,
    )) {
      const column = requireValue(vectors[0], 'Missing inner key vector');
      if (!signal) {
        for (let index = 0; index < rowCount; index++) {
          addKey(scalarKey(column.get(index)));
        }
        continue;
      }
      for (let index = 0; index < rowCount; index++) {
        if (++count % cooperativeYieldInterval === 0 &&
          cooperativeYieldsEnabled(signal)) {
          await cooperativeYield(signal);
        } else {
          signal.throwIfAborted();
        }
        const key = scalarKey(column.get(index));
        addKey(key);
      }
    }
  } else {
    for await (const row of flattenBatches(batches, signal)) {
      const key = keys.inner(row);
      addKey(key);
    }
  }
  return (row) => {
    const key = keys.outer(row);
    return key !== null && groups.has(key);
  };
}

async function bindDiffering(
  batches: Batches,
  keys: RowKeys,
  innerColumn: number,
  outerColumn: number,
  signal?: AbortSignal,
): Promise<BoundSubquery> {
  // A second distinct witness makes any non-null probe match.
  const different = Symbol();
  const groups = new Map<HashKey, HashKey | typeof different>();
  const memory = subqueryMemory(signal, 'Correlated EXISTS');
  for await (const row of flattenBatches(batches, signal)) {
    const key = keys.inner(row);
    const value = row[innerColumn];
    if (key === null || value === null) {
      continue;
    }
    const previous = groups.get(key);
    if (previous === different) {
      continue;
    }
    const witness = hashKey(requireValue(value, 'Missing inner witness'));
    if (previous === undefined) {
      memory?.value(key, memoryEstimateBytes.mapEntryKey);
      memory?.value(witness, 0);
      groups.set(key, witness);
    } else if (previous !== witness) {
      memory?.adjust(-valueBytes(previous));
      groups.set(key, different);
    }
  }
  return (row) => {
    const value = row[outerColumn];
    const key = keys.outer(row);
    if (key === null || value === null) {
      return false;
    }
    const witness = groups.get(key);
    return (
      witness !== undefined &&
      (witness === different ||
        witness !== hashKey(requireValue(value, 'Missing outer witness')))
    );
  };
}

function isMembership(kind: SubqueryKind): boolean {
  return kind === 'IN' || kind === 'NOT IN';
}

async function bindCandidates(
  execution: CorrelatedExecution,
  relation: Relation,
  batches: Batches,
  keys: RowKeys,
  signal: AbortSignal | undefined,
): Promise<BoundSubquery> {
  const groups = new Map<HashKey, SqlRow[]>();
  const memory = subqueryMemory(signal, 'Correlated subquery');
  for await (const row of flattenBatches(batches, signal)) {
    const key = keys.inner(row);
    if (key === null) {
      continue;
    }
    const values = row.slice(execution.keyCount);
    memory?.row(values, memoryEstimateBytes.rowReference);
    const bucket = groups.get(key);
    if (bucket) {
      bucket.push(values);
    } else {
      memory?.value(key, memoryEstimateBytes.correlatedGroupKey);
      groups.set(key, [values]);
    }
  }
  const { kind, hasAggregate, keyCount, predicate, outerWidth, project } =
    execution;
  const { comparison } = execution;
  const matches =
    comparison === undefined
      ? equal
      : (leftValue: SqlValue, rightValue: SqlValue) =>
          equal(
            promoteValue(leftValue, comparison),
            promoteValue(rightValue, comparison),
          );
  const membership = isMembership(kind);
  const negate = kind === 'NOT IN';
  return async (row, operand) => {
    const key = keys.outer(row);
    const candidates = key === null ? undefined : groups.get(key);
    if (!candidates && membership && hasAggregate) {
      const match = matches(
        requireValue(operand, 'Missing subquery operand')(row),
        relation.emptyAggregate?.()[keyCount] ?? null,
      );
      return match === null ? null : match !== negate;
    }
    const outer = predicate.length ? row.slice(0, outerWidth) : [];
    let result: SqlValue = null;
    let found = false;
    let probe: SqlValue = null;
    let unknown = false;
    let work = 0;
    for (const candidate of candidates ?? []) {
      if (cooperativeYieldDue(signal, ++work)) {
        await cooperativeYield(signal);
      }
      const values = predicate.length
        ? [...outer, ...candidate]
        : candidate;
      if (!predicate.every((test) => truth(test(values)) === true)) {
        continue;
      }
      if (kind === 'exists') {
        return true;
      }
      const value = project
        ? project(values)
        : requireValue(candidate[0], 'Missing subquery value');
      if (membership) {
        if (!found) {
          probe = requireValue(operand, 'Missing subquery operand')(row);
        }
        const match = matches(probe, value);
        if (match === true) {
          return !negate;
        }
        unknown ||= match === null;
      } else {
        if (found) {
          throw new SqlError(
            'CARDINALITY_VIOLATION',
            'Scalar subquery returned more than one row',
          );
        }
        result = value;
      }
      found = true;
    }
    if (membership) {
      return unknown ? null : negate;
    }
    return kind === 'exists' ? false : result;
  };
}

async function bindScalar(
  relation: Relation,
  batches: Batches,
  keys: RowKeys,
  keyCount: number,
  signal?: AbortSignal,
): Promise<BoundSubquery> {
  const values = new Map<HashKey, SqlValue>();
  const multiple = new Set<HashKey>();
  const memory = subqueryMemory(signal, 'Correlated scalar subquery');
  for await (const row of flattenBatches(batches, signal)) {
    const key = keys.inner(row);
    if (key === null) {
      continue;
    }
    if (values.has(key)) {
      if (!multiple.has(key)) {
        memory?.value(key, memoryEstimateBytes.mapEntryKey);
        multiple.add(key);
      }
      continue;
    }
    const value = requireValue(row[keyCount], 'Missing subquery value');
    memory?.value(key, memoryEstimateBytes.mapEntryKey);
    memory?.value(value, memoryEstimateBytes.valueSlot);
    values.set(key, value);
  }
  return (row) => {
    const key = keys.outer(row);
    if (key === null) {
      return relation.emptyAggregate?.()[keyCount] ?? null;
    }
    if (multiple.has(key)) {
      throw new SqlError(
        'CARDINALITY_VIOLATION',
        'Scalar subquery returned more than one row',
      );
    }
    const value = values.get(key);
    return value === undefined
      ? (relation.emptyAggregate?.()[keyCount] ?? null)
      : value;
  };
}

async function bindHaving(
  execution: CorrelatedExecution,
  relation: Relation,
  batches: Batches,
  keys: RowKeys,
  havingSlot: number,
  signal?: AbortSignal,
): Promise<BoundSubquery> {
  const groups = new Map<HashKey, SqlRow>();
  const memory = subqueryMemory(signal, 'Correlated HAVING');
  for await (const row of flattenBatches(batches, signal)) {
    const key = keys.inner(row);
    if (key !== null) {
      const previous = groups.get(key);
      if (previous) {
        memory?.adjust(-rowBytes(previous));
      } else {
        memory?.value(key, memoryEstimateBytes.mapEntryKey);
      }
      memory?.row(row, 0);
      groups.set(key, row);
    }
  }
  const { kind, keyCount, comparison } = execution;
  const negate = kind === 'NOT IN';
  return (row, operand) => {
    const key = keys.outer(row);
    const group = (key === null ? undefined : groups.get(key)) ??
      relation.emptyAggregate?.();
    const passes = group?.[havingSlot] === true;
    if (kind === 'exists') {
      return passes;
    }
    if (!passes) {
      return kind === 'scalar' ? null : negate;
    }
    const value = requireValue(group?.[keyCount], 'Missing subquery value');
    if (kind === 'scalar') {
      return value;
    }
    const probe = requireValue(operand, 'Missing subquery operand')(row);
    const match = comparison === undefined
      ? equal(probe, value)
      : equal(promoteValue(probe, comparison), promoteValue(value, comparison));
    return match === null ? null : match !== negate;
  };
}

export async function bindCorrelated(
  execution: CorrelatedExecution,
  signal?: AbortSignal,
  outerRows?: readonly SqlRow[],
): Promise<BoundSubquery> {
  const relation = restrictRelation(execution, outerRows);
  const batches =
    batchesFor(relation, signal) ?? singletonBatches(relation.rows(signal));
  const { keyCount, unknownKeys, outerKeys, kind, predicate, differing } =
    execution;
  const keys = correlationKeys(keyCount, unknownKeys, outerKeys);
  if (execution.havingSlot !== undefined) {
    return bindHaving(
      execution, relation, batches, keys, execution.havingSlot, signal,
    );
  }
  if (kind === 'exists' && predicate.length === 0) {
    return bindExists(relation, batches, keys, signal);
  }
  if (differing !== undefined) {
    return bindDiffering(batches, keys, keyCount, differing, signal);
  }
  if (kind === 'exists' || isMembership(kind) || execution.project) {
    return bindCandidates(execution, relation, batches, keys, signal);
  }
  return bindScalar(relation, batches, keys, keyCount, signal);
}
