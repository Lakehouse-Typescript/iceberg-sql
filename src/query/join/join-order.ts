import {
  compileInnerJoin, type InnerJoinInput,
} from 'spark-typescript/execution';
import { defaultEstimatedJoinRows } from './join-policy.ts';
import type { Expr } from '../../parser/ast.ts';
import {
  expressionChildren, findColumnIndex,
} from '../../expression/expression.ts';
import type { ScopeColumn } from '../../expression/expression.ts';
import { mapBatch, transformBatches } from '../../query-plan/plan.ts';
import type { Relation, RuntimeFilters } from '../../query-plan/plan.ts';
import type { SqlRow } from '../../values/values.ts';
import { references } from './join-predicates.ts';
import {
  joinColumn,
  joinValue,
} from './join-keys.ts';
import { joinRelations } from './join-relation.ts';
import { requireValue } from '../../shared/require-value.ts';
import { workingMemory } from '../../runtime/working-memory.ts';

interface JoinColumn {
  readonly column: ScopeColumn;
  readonly source: bigint;
}

type JoinKey = readonly [JoinColumn, JoinColumn];

interface JoinCondition {
  readonly expression: Expr;
  readonly sources: bigint;
  readonly columns: readonly JoinColumn[];
  readonly key: JoinKey | undefined;
}

function bindJoinConditions(
  inputs: readonly InnerJoinInput<Relation>[],
  conditions: readonly Expr[],
): JoinCondition[] {
  const scope = inputs.flatMap(({ relation }) => relation.columns);
  const sourceBySlot = inputs.flatMap(({ relation, sources }) =>
    relation.columns.map(() => sources),
  );
  const bound: JoinCondition[] = [];
  for (const expression of conditions) {
    if (!Number.isFinite(references(expression))) {
      continue;
    }
    const columns: JoinColumn[] = [];
    let sources = 0n;
    const bind = (part: Expr): boolean => {
      if (part.type !== 'ref') {
        return expressionChildren(part).every(bind);
      }
      const slot = findColumnIndex(scope, part);
      if (slot === -1) {
        return false;
      }
      const source = requireValue(sourceBySlot[slot], 'Missing join source');
      sources |= source;
      columns.push({ column: joinColumn(scope, slot), source });
      return true;
    };
    if (!bind(expression) || (sources & (sources - 1n)) === 0n) {
      continue;
    }
    const [leftColumn, rightColumn] = columns;
    const key: JoinKey | undefined =
      expression.type === 'binary' &&
      expression.op === '=' &&
      expression.left.type === 'ref' &&
      expression.right.type === 'ref' &&
      leftColumn &&
      rightColumn &&
      leftColumn.column.type !== 'unknown' &&
      rightColumn.column.type !== 'unknown'
        ? [leftColumn, rightColumn]
        : undefined;
    bound.push({ expression, sources, columns, key });
  }
  return bound;
}

export function joinInnerInputs(
  inputs: readonly Relation[],
  conditions: readonly Expr[],
  parameters: SqlRow,
  preserveColumnOrder = true,
  required?: ReadonlySet<ScopeColumn>,
  maxStringLength?: number,
): Relation {
  const result = compileInnerJoin<Relation, Expr, ScopeColumn>(
    inputs,
    (leaves) => bindJoinConditions(leaves, conditions),
    (left, right, tests, output) => joinRelations(
      left, right, 'INNER JOIN', tests, parameters,
        undefined, output, maxStringLength,
    ),
    required,
    defaultEstimatedJoinRows,
  );
  if (!preserveColumnOrder) {
    return result;
  }
  const columns = inputs.flatMap((input) => input.columns);
  const order = columns.map((column) => result.columns.indexOf(column));
  if (order.every((index, natural) => index === natural)) {
    return result;
  }
  const project = (row: SqlRow) =>
    order.map((index) => joinValue(row, index));
  const remap = (filter?: RuntimeFilters) =>
    filter?.map((entry) => ({
      ...entry,
      column: requireValue(order[entry.column], 'Missing join filter column'),
    }));
  const batches = result.batches;
  return {
    columns,
    estimatedRows: result.estimatedRows,
    plan: result.plan,
    supportsRuntimeFilter: result.supportsRuntimeFilter,
    ...(batches && {
      batches: (signal?: AbortSignal, filter?: RuntimeFilters) =>
        transformBatches(
          batches.call(result, signal, remap(filter)),
          (batch) => mapBatch(batch, project, signal),
          signal,
          true,
          workingMemory(signal),
        ),
    }),
    async *rows(signal, filter) {
      for await (const row of result.rows(signal, remap(filter))) {
        yield project(row);
      }
    },
  };
}
