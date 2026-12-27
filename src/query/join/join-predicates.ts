import { bindWhere, filterColumnBatches } from '../select/select-stream.ts';
import type { Expr, From } from '../../parser/ast.ts';
import {
  compileColumnExpression, compilePredicate,
  expressionChildren,
  matchesQualifier,
} from '../../expression/expression.ts';
import type { ScopeColumn } from '../../expression/expression.ts';
import {
  filterBatch, transformBatches,
} from '../../query-plan/plan.ts';
import type { Relation, RuntimeFilters } from '../../query-plan/plan.ts';
import { profiled } from '../../runtime/profile.ts';
import { estimateSqlFilterRows } from '../../query-plan/filter-estimate.ts';
import { truth } from '../../values/values.ts';
import type { SqlRow } from '../../values/values.ts';
import { requireValue } from '../../shared/require-value.ts';
import { sameIdentifier } from '../../parser/identifiers.ts';
import { workingMemory } from '../../runtime/working-memory.ts';
import {
  isLeftOnlyJoin,
  nullExtendsLeftInput,
  nullExtendsRightInput,
} from './join-type.ts';
import {
  cooperativeYield,
  cooperativeYieldInterval,
  cooperativeYieldsEnabled,
} from '../../runtime/cooperative.ts';

export function conjunctions(expression: Expr | null | undefined): Expr[] {
  if (!expression) {
    return [];
  }
  if (expression.type !== 'binary' || expression.op !== 'AND') {
    return [expression];
  }
  return [
    ...conjunctions(expression.left),
    ...conjunctions(expression.right),
  ];
}

export interface PredicateCandidate {
  readonly expression: Expr;
  /** Position of the complete WHERE conjunct this candidate enforces. */
  readonly whereIndex?: number | undefined;
}

export function impliedConjunctions(
  expression: Expr | null | undefined,
  whereIndex?: number,
): PredicateCandidate[] {
  if (expression?.type === 'binary' && expression.op === 'OR') {
    const left = impliedConjunctions(expression.left);
    const right = new Set(
      impliedConjunctions(expression.right).map(({ expression }) =>
        JSON.stringify(expression),
      ),
    );
    return [
      { expression, whereIndex },
      ...left.filter((item) => right.has(JSON.stringify(item.expression))),
    ];
  }
  if (expression?.type === 'binary' && expression.op === 'AND') {
    return [
      ...impliedConjunctions(expression.left),
      ...impliedConjunctions(expression.right),
    ];
  }
  return expression ? [{ expression, whereIndex }] : [];
}

export function references(expression: Expr): number {
  if (expression.type === 'ref') {
    return 1;
  }
  if (
    expression.type === 'select' ||
    expression.type === 'with' ||
    expression.type === 'values' ||
    expression.type === 'set' ||
    expression.type === 'ordered'
  ) {
    return Infinity;
  }
  return expressionChildren(expression).reduce(
    (count, child) => count + references(child),
    0,
  );
}

export function usesOnly(
  expression: Expr,
  columns: readonly ScopeColumn[],
): boolean {
  if (expression.type === 'ref') {
    return columns.some(
      (column) =>
        sameIdentifier(column.name, expression.name) &&
        matchesQualifier(column, expression.table),
    );
  }
  return expressionChildren(expression).every((child) =>
    usesOnly(child, columns),
  );
}

export function scanConditions(
  sources: readonly From[],
  where: readonly PredicateCandidate[],
): PredicateCandidate[][] {
  const filters: PredicateCandidate[][] = sources.map(() => []);
  const nullable = new Set<number>();
  const hidden = new Set<number>();
  let group = 0;
  for (const [index, { join }] of sources.entries()) {
    if (!join) {
      group = index;
      continue;
    }
    const terms = impliedConjunctions(join.on);
    if (
      join.type !== 'LEFT JOIN' &&
      join.type !== 'FULL JOIN' &&
      join.type !== 'SEMI JOIN' &&
      join.type !== 'ANTI JOIN'
    ) {
      for (let left = group; left < index; left++) {
        if (!nullable.has(left)) {
          requireValue(filters[left], 'Missing left scan filter').push(
            ...terms,
          );
        }
      }
    }
    if (join.type !== 'RIGHT JOIN' && join.type !== 'FULL JOIN') {
      requireValue(filters[index], 'Missing right scan filter').push(
        ...terms,
      );
    }
    if (nullExtendsLeftInput(join.type)) {
      for (let left = group; left < index; left++) {
        nullable.add(left);
      }
    }
    if (nullExtendsRightInput(join.type)) {
      nullable.add(index);
    }
    if (isLeftOnlyJoin(join.type)) {
      hidden.add(index);
    }
  }
  for (const [index, filter] of filters.entries()) {
    if (!nullable.has(index) && !hidden.has(index)) {
      filter.push(...where);
    }
  }
  return filters;
}

export function localScanConditions(
  terms: readonly PredicateCandidate[],
  columns: readonly ScopeColumn[],
  scope: readonly ScopeColumn[],
  namedKeys?: ReadonlySet<string>,
): PredicateCandidate[] {
  const unambiguous = (expression: Expr): boolean =>
    expression.type === 'ref'
      ? (expression.table !== undefined ||
          !namedKeys?.has(expression.name)) &&
        scope.filter(
          (column) =>
            sameIdentifier(column.name, expression.name) &&
            matchesQualifier(column, expression.table),
        ).length === 1
      : expressionChildren(expression).every(unambiguous);
  return localConditions(terms, columns, unambiguous);
}

function localConditions(
  terms: readonly PredicateCandidate[],
  columns: readonly ScopeColumn[],
  unambiguous = (_term: Expr) => true,
): PredicateCandidate[] {
  const direct = (term: Expr): boolean =>
    term.type === 'binary' &&
    ['=', '!=', '<', '<=', '>', '>='].includes(term.op) &&
    [term.left, term.right].every(({ type }) =>
      ['ref', 'string', 'integer', 'numeric', 'boolean', 'null'].includes(
        type,
      ),
    );
  function project(
    candidate: PredicateCandidate,
    derived = false,
  ): PredicateCandidate | undefined {
    const term = candidate.expression;
    const count = references(term);
    if (
      (!derived || direct(term)) &&
      count > 0 &&
      Number.isFinite(count) &&
      usesOnly(term, columns) &&
      unambiguous(term)
    ) {
      return candidate;
    }
    if (term.type !== 'binary' || (term.op !== 'AND' && term.op !== 'OR')) {
      return;
    }
    const left = project({ expression: term.left }, true),
      right = project({ expression: term.right }, true);
    if (left && right) {
      return {
        expression: {
          ...term,
          left: left.expression,
          right: right.expression,
        },
      };
    }
    if (term.op === 'AND') {
      return left ?? right;
    }
  }
  const distinct = new Map<string, PredicateCandidate>();
  for (const term of terms) {
    const projected = project(term);
    if (projected) {
      distinct.set(JSON.stringify(projected.expression), projected);
    }
  }
  return [...distinct.values()];
}

export function localFilters(
  relation: Relation,
  conditions: readonly PredicateCandidate[],
  parameters: SqlRow,
  maxStringLength?: number,
): Relation {
  const local = localConditions(conditions, relation.columns).map(
    ({ expression }) => expression,
  );
  if (!local.length) {
    return relation;
  }
  const tests = local.map((condition) =>
    compilePredicate(condition, {
      columns: relation.columns, parameters, maxStringLength,
    }),
  );
  const passes = (row: SqlRow) =>
    tests.every((predicate) => truth(predicate(row)) === true);
  const batches = relation.batches;
  const scan = relation.columnBatches;
  const predicate = scan && bindWhere(local,
    term => compileColumnExpression(term, {
    columns: relation.columns, parameters, maxStringLength,
  }));
  return profiled({
    columns: relation.columns,
    estimatedRows: estimateSqlFilterRows(
      relation.estimatedRows,
      relation.columns,
      local,
      parameters,
      true,
    ),
    supportsRuntimeFilter: relation.supportsRuntimeFilter,
    plan: {
      operator: 'Filter',
      detail: `${local.length} input predicates`,
      inputs: [relation.plan],
    },
    ...(scan && predicate && {
      columnBatches: (signal?: AbortSignal, runtimeFilters?: RuntimeFilters) =>
        filterColumnBatches(scan.call(relation, signal, runtimeFilters),
          predicate, signal),
    }),
    ...(batches && {
      batches: (signal?: AbortSignal, runtimeFilters?: RuntimeFilters) =>
        transformBatches(
          batches.call(relation, signal, runtimeFilters),
          (batch) => filterBatch(batch, passes, signal),
          signal,
          true,
          workingMemory(signal),
        ),
    }),
    async *rows(signal, runtimeFilters) {
      let count = 0;
      for await (const row of relation.rows(signal, runtimeFilters)) {
        if (signal && ++count % cooperativeYieldInterval === 0) {
          if (cooperativeYieldsEnabled(signal)) {
            await cooperativeYield(signal);
          }
        }
        if (passes(row)) {
          yield row;
        }
      }
    },
  });
}
