import {
  rowBytes, subqueryMemory, valueBytes,
} from '../../runtime/working-memory.ts';
import { SqlError } from '../../shared/errors.ts';
import type { Evaluate } from '../../expression/expression.ts';
import { batchesFor, flattenBatches } from '../../query-plan/plan.ts';
import type { Relation, RowBatch } from '../../query-plan/plan.ts';
import { requireValue } from '../../shared/require-value.ts';
import { outerKeyPredicate } from './subquery-expressions.ts';
import { conjunction } from '../../expression/expression.ts';
import type { BoundSubquery } from './subquery-types.ts';
import {
  bindCandidates, comparisonFor,
} from './subquery-bind-candidates.ts';
import type {
  Batches,
  CorrelatedExecution,
  RowKeys,
} from './subquery-bind-types.ts';
import {
  checkComparable,
  hashKey,
  pairHashKey,
  rowKey,
  valueType,
} from '../../values/values.ts';
import type {
  HashKey,
  SqlRow,
  SqlType,
  SqlValue,
} from '../../values/values.ts';
import {
  cooperativeYield,
  cooperativeYieldInterval,
  cooperativeYieldsEnabled,
} from '../../runtime/cooperative.ts';
import {
  maxRestrictedRelationRows,
  restrictedKeyEstimateDivisor,
  restrictedRelationEstimateDivisor,
} from './subquery-policy.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';

function makeKey(values: SqlRow): HashKey | null {
  if (values.includes(null)) {
    return null;
  }
  const [first, second] = values;
  if (values.length === 1) {
    return hashKey(requireValue(first, 'Missing first subquery key'));
  }
  if (values.length === 2) {
    return pairHashKey(
      requireValue(first, 'Missing first subquery key'),
      requireValue(second, 'Missing second subquery key'),
    );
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
  const { kind, keyCount } = execution;
  const comparison = comparisonFor(
    execution.comparison, execution.comparisonOperator,
  );
  const negate = kind === 'NOT IN';
  return (row, operand) => {
    const key = keys.outer(row);
    const group = (key === null ? undefined : groups.get(key)) ??
      relation.emptyAggregate?.();
    const passes = execution.offset === 0 && execution.limit > 0 &&
      group?.[havingSlot] === true;
    if (kind === 'exists') {
      return passes;
    }
    if (!passes) {
      return kind === 'scalar'
        ? null
        : kind === 'ALL' || kind === 'NOT IN';
    }
    const value = requireValue(group?.[keyCount], 'Missing subquery value');
    if (kind === 'scalar') {
      return value;
    }
    const probe = requireValue(operand, 'Missing subquery operand')(row);
    const match = comparison(probe, value);
    if (kind === 'ALL' || kind === 'ANY') {
      return match;
    }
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
  if (execution.havingSlot !== undefined && !execution.grouped) {
    return bindHaving(
      execution, relation, batches, keys, execution.havingSlot, signal,
    );
  }
  if (
    kind === 'exists' && execution.havingSlot === undefined &&
    predicate.length === 0 &&
    execution.limit === Infinity && execution.offset === 0
  ) {
    return bindExists(relation, batches, keys, signal);
  }
  if (
    differing !== undefined && !execution.grouped &&
    execution.limit === Infinity && execution.offset === 0
  ) {
    return bindDiffering(batches, keys, keyCount, differing, signal);
  }
  if (
    kind === 'exists' || kind === 'IN' || kind === 'NOT IN' ||
    kind === 'ALL' || kind === 'ANY' ||
    execution.project ||
    (kind === 'scalar' && (execution.grouped || execution.limit !== Infinity ||
      execution.offset > 0))
  ) {
    return bindCandidates(execution, relation, batches, keys, signal);
  }
  return bindScalar(relation, batches, keys, keyCount, signal);
}
