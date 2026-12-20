import { invalidArgument } from '../shared/errors.ts';
import { decimalScale } from '../query-plan/output-column.ts';
import type { Relation } from '../query-plan/plan.ts';
import {
  inheritProfile, profileRepeatedPlan, profiled,
} from '../runtime/profile.ts';
import { icebergNestedType } from '../iceberg/scan/read-values.ts';
import type { IcebergFieldType } from '../table-source/source.ts';
import type { SelectStatement, WithStatement } from '../parser/ast.ts';
import { recursiveReferences } from './table-references.ts';
import { rowKey } from '../values/values.ts';
import { isTimestampType } from '../values/temporal-types.ts';
import type { SqlRow } from '../values/values.ts';
import { requireValue } from '../shared/require-value.ts';
import { recursionLevel, SqlLimitError } from '../runtime/limits.ts';
import type { ResolvedSqlLimits } from '../runtime/limits.ts';
import {
  addMemoryTrackedSetValue,
  inheritWorkingMemory,
  scopeSubqueryMemory,
  workingMemory,
} from '../runtime/working-memory.ts';
import {
  inheritJoinBudget, inheritScanBudget,
} from '../runtime/query-limits.ts';
import { memoryEstimateBytes } from '../runtime/memory-estimates.ts';
import type { MemoryReservation } from '../runtime/working-memory.ts';
import {
  disposeLinkedAbortSignal,
  linkAbortSignal,
} from '../shared/linked-abort-signal.ts';

export function recursiveTerms(
  query: SelectStatement,
  name: string,
): {
  anchor: SelectStatement;
  step: SelectStatement;
  all: boolean;
} | undefined {
  if (!recursiveReferences(query, name).found) {
    return;
  }
  const helpers: WithStatement[] = [];
  while (query.type === 'with') {
    helpers.push(query);
    query = query.in;
  }
  const surround = (term: SelectStatement): SelectStatement =>
    helpers.reduceRight((body, helper) => ({ ...helper, in: body }), term);
  if (query.type !== 'set' || query.operation !== 'union') {
    throw invalidArgument(
      `Recursive CTE ${name} requires an anchor and a recursive term ` +
        'joined by UNION',
    );
  }
  if (recursiveReferences(surround(query.left), name).found) {
    throw invalidArgument(
      `The anchor and its CTEs cannot refer to recursive CTE ${name}`,
    );
  }
  const step = surround(query.right);
  const { blocked } = recursiveReferences(step, name);
  if (blocked) {
    throw invalidArgument(
      `Recursive reference to ${name} is not allowed under ${blocked}`,
    );
  }
  return { anchor: surround(query.left), step, all: query.all };
}

function sameFieldType(
  leftType: IcebergFieldType,
  rightType: IcebergFieldType,
): boolean {
  const leftNestedType = icebergNestedType(leftType);
  const rightNestedType = icebergNestedType(rightType);
  if (
    leftNestedType?.type === 'struct' &&
    rightNestedType?.type === 'struct'
  ) {
    return (
      leftNestedType.fields.length === rightNestedType.fields.length &&
      leftNestedType.fields.every((field, index) => {
        const other = rightNestedType.fields[index];
        return (
          other !== undefined &&
          field.name === other.name &&
          sameFieldType(field.type, other.type)
        );
      })
    );
  }
  if (
    leftNestedType?.type === 'list' &&
    rightNestedType?.type === 'list'
  ) {
    return sameFieldType(leftNestedType.element, rightNestedType.element);
  }
  if (
    leftNestedType?.type === 'map' &&
    rightNestedType?.type === 'map'
  ) {
    return (
      sameFieldType(leftNestedType.key, rightNestedType.key) &&
      sameFieldType(leftNestedType.value, rightNestedType.value)
    );
  }
  return (
    !leftNestedType &&
    !rightNestedType &&
    (typeof leftType === 'string' ? leftType : leftType.type) ===
      (typeof rightType === 'string' ? rightType : rightType.type)
  );
}

async function* recursiveRound(
  input: Relation,
  signal: AbortSignal | undefined,
) {
  if (!signal || !workingMemory(signal)) {
    yield* input.rows(signal);
    return;
  }
  const scoped = linkAbortSignal(signal);
  inheritWorkingMemory(scoped, signal);
  inheritScanBudget(scoped, signal);
  inheritJoinBudget(scoped, signal);
  inheritProfile(scoped, signal);
  const release = scopeSubqueryMemory(scoped);
  try {
    yield* input.rows(scoped);
  } finally {
    release();
    disposeLinkedAbortSignal(scoped);
  }
}

export function recursiveRelation(
  name: string,
  anchor: Relation,
  planStep: (previous: Relation) => Relation,
  limits: ResolvedSqlLimits,
  bindingLevel: number | undefined,
  all: boolean,
): Relation {
  const maxLevel = recursionLevel(limits, bindingLevel);
  const maxRows = limits.maxRecursionRows;
  const previous = (round: readonly SqlRow[]): Relation => profiled({
    columns: anchor.columns,
    plan: { operator: 'PreviousIteration', detail: name },
    async *rows(signal) {
      signal?.throwIfAborted();
      yield* round;
    },
  });
  const step = planStep(previous([]));
  if (anchor.columns.length !== step.columns.length) {
    throw invalidArgument(
      `Recursive CTE ${name} requires the same number of columns in each term`,
    );
  }
  const columns = anchor.columns.map((column, index) => {
    const next = requireValue(step.columns[index], 'Missing CTE step column');
    const leftType = column.icebergType;
    const rightType = next.icebergType;
    const differentDecimals =
      leftType !== undefined &&
      rightType !== undefined &&
      decimalScale(leftType) !== undefined &&
      decimalScale(rightType) !== undefined &&
      leftType.replace(/\s/g, '') !== rightType.replace(/\s/g, '');
    if (
      next.type !== 'unknown' &&
      (column.type !== next.type ||
        differentDecimals ||
        (column.icebergFieldType &&
          next.icebergFieldType &&
          !sameFieldType(column.icebergFieldType, next.icebergFieldType)))
    ) {
      throw invalidArgument(
        `Recursive CTE ${name} column ${index + 1} requires matching types ` +
          `(${leftType ?? column.type}, ${rightType ?? next.type})`,
      );
    }
    return isTimestampType(column.type) &&
      next.icebergType?.endsWith('_ns')
      ? { ...column, icebergType: next.icebergType }
      : column;
  });
  return profiled({
    columns,
    plan: {
      operator: 'RecursiveUnion',
      detail:
        `${name}, UNION ${all ? 'ALL' : 'DISTINCT'}, max level ${maxLevel}`,
      inputs: [anchor.plan, step.plan],
    },
    async *rows(signal) {
      let input = anchor;
      let produced = 0;
      const budget = workingMemory(signal);
      const seen = all ? undefined : new Set<string>();
      const seenMemory = seen
        ? budget?.reserve('RecursiveUnion distinct keys')
        : undefined;
      let previousMemory: MemoryReservation | undefined;
      let currentMemory: MemoryReservation | undefined;
      try {
        for (let level = 1; ; level++) {
          signal?.throwIfAborted();
          currentMemory = budget?.reserve('RecursiveUnion');
          const rows: SqlRow[] = [];
          const output = level === 1
            ? input.rows(signal)
            : recursiveRound(input, signal);
          for await (const row of output) {
            signal?.throwIfAborted();
            if (level > maxLevel) {
              throw new SqlLimitError(
                'maxRecursionLevel', maxLevel, level,
                `Recursive CTE ${name} exceeded its recursion level limit of ` +
                  maxLevel,
              );
            }
            if (seen && duplicateRow(seen, row, seenMemory)) {
              continue;
            }
            if (++produced > maxRows) {
              throw new SqlLimitError(
                'maxRecursionRows', maxRows, produced,
                `Recursive CTE ${name} exceeded its recursion row limit of ` +
                  maxRows,
              );
            }
            currentMemory?.row(row, memoryEstimateBytes.rowReference);
            rows.push(row);
            yield row;
            signal?.throwIfAborted();
          }
          if (!rows.length) {
            return;
          }
          // Rebind subqueries and local CTEs to this round's rows.
          input = planStep(previous(rows));
          profileRepeatedPlan(input.plan, step.plan, signal);
          previousMemory?.release();
          previousMemory = currentMemory;
          currentMemory = undefined;
        }
      } finally {
        previousMemory?.release();
        currentMemory?.release();
        seenMemory?.release();
      }
    },
  });
}

function duplicateRow(
  seen: Set<string>,
  row: SqlRow,
  memory?: MemoryReservation,
): boolean {
  const key = rowKey(row);
  return !addMemoryTrackedSetValue(seen, key, memory);
}
