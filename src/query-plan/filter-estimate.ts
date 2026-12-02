import {
  compileExpression, findColumnIndex,
} from '../expression/expression.ts';
import type { ScopeColumn } from '../expression/expression.ts';
import type { ScanPredicate } from '../table-source/scan-predicate.ts';
import type { Column } from '../table-source/source.ts';
import type { Expr } from '../parser/ast.ts';
import { maximumDecimalPrecision } from '../values/constants.ts';
import { isDecimal, keyPart } from '../values/values.ts';
import type { SqlRow } from '../values/values.ts';
import { requireValue } from '../shared/require-value.ts';

const filterSelectivity = Object.freeze({
  unknownPredicate: 0.25,
  likePredicate: 0.1,
  noHeuristic: 1,
});

interface PointDomain {
  readonly slot: number;
  readonly values: Set<string>;
}

function mergeValues(
  left: Set<string>,
  right: Set<string>,
  union: boolean,
): Set<string> {
  const [smaller, larger] =
    left.size <= right.size ? [left, right] : [right, left];
  if (union) {
    for (const value of smaller) {
      larger.add(value);
    }
    return larger;
  }
  for (const value of smaller) {
    if (!larger.has(value)) {
      smaller.delete(value);
    }
  }
  return smaller;
}

function combine(
  left: PointDomain | undefined,
  right: PointDomain | undefined,
  union: boolean,
): PointDomain | undefined {
  if (!left || !right || left.slot !== right.slot) {
    return;
  }
  return {
    slot: left.slot,
    values: mergeValues(left.values, right.values, union),
  };
}

function distinctCount(column?: Column): number | undefined {
  const count = column?.distinctValues;
  return count !== undefined && Number.isFinite(count) && count >= 0
    ? count
    : undefined;
}

function filteredRows(
  rows: number,
  columns: readonly Column[],
  estimates: Iterable<PointDomain | number, unknown, unknown>,
): number {
  let matchingFraction = 1;
  const valuesByColumn = new Map<number, Set<string>>();
  for (const estimate of estimates) {
    if (typeof estimate === 'number') {
      matchingFraction *= estimate;
    } else {
      const { slot, values } = estimate;
      const existingValues = valuesByColumn.get(slot);
      valuesByColumn.set(
        slot,
        existingValues ? mergeValues(existingValues, values, false) : values,
      );
    }
  }
  for (const [slot, values] of valuesByColumn) {
    if (!values.size) {
      return 0;
    }
    const distinctValueCount = requireValue(
      distinctCount(columns[slot]),
      'Missing distinct count for filter domain',
    );
    if (distinctValueCount === 0) {
      return 0;
    }
    matchingFraction *= Math.min(1, values.size / distinctValueCount);
  }
  return matchingFraction === 1
    ? rows
    : Math.min(rows, Math.max(1, rows * matchingFraction));
}

export function estimateScanFilterRows(
  rows: number | undefined,
  columns: readonly Column[],
  predicates: readonly ScanPredicate[],
  useHeuristics = false,
): number | undefined {
  if (!rows || !predicates.length) {
    return rows;
  }
  function point(predicate: ScanPredicate): PointDomain | undefined {
    if (predicate.op === 'runtime') {
      return;
    }
    if ('predicates' in predicate) {
      const [first, ...rest] = predicate.predicates;
      let domain = first && point(first);
      for (const term of rest) {
        if (!domain) {
          break;
        }
        domain = combine(domain, point(term), predicate.op === 'or');
      }
      return domain;
    }
    if (
      (predicate.op !== 'eq' && predicate.op !== 'in') ||
      predicate.column.length !== 1
    ) {
      return;
    }
    const slot = columns.findIndex(
      ({ name }) => name === predicate.column[0],
    );
    if (distinctCount(columns[slot]) === undefined) {
      return;
    }
    return {
      slot,
      values: new Set(
        (predicate.op === 'in' ? predicate.values : [predicate.value]).map(
          keyPart,
        ),
      ),
    };
  }
  function* estimates(
    terms: readonly ScanPredicate[],
  ): Generator<PointDomain | number, void, unknown> {
    for (const term of terms) {
      if (term.op === 'and' && !useHeuristics) {
        yield* estimates(term.predicates);
      } else {
        yield point(term) ??
          (useHeuristics
            ? filterSelectivity.unknownPredicate
            : filterSelectivity.noHeuristic);
      }
    }
  }
  return filteredRows(rows, columns, estimates(predicates));
}

function pointLiteral(expression: Expr): boolean {
  return (
    expression.type === 'integer' ||
    expression.type === 'numeric' ||
    expression.type === 'string' ||
    expression.type === 'boolean' ||
    expression.type === 'parameter' ||
    expression.type === 'null'
  );
}

function pointValues(expression: Extract<Expr, { type: 'binary' }>) {
  const { op, left, right } = expression;
  if (left.type === 'ref' && op === 'IN' && right.type === 'list') {
    return { reference: left, constants: right.expressions };
  }
  if (op === '=') {
    if (left.type === 'ref') {
      return { reference: left, constants: [right] };
    }
    if (right.type === 'ref') {
      return { reference: right, constants: [left] };
    }
  }
}

export function estimateSqlFilterRows(
  rows: number | undefined,
  columns: readonly ScopeColumn[],
  predicates: readonly Expr[],
  parameters: SqlRow,
  useHeuristics = false,
): number | undefined {
  if (!rows || !predicates.length) {
    return rows;
  }
  if (!useHeuristics && !columns.some(distinctCount)) {
    return rows;
  }
  function point(expression: Expr): PointDomain | undefined {
    if (expression.type !== 'binary') {
      return;
    }
    const { op, left, right } = expression;
    if (op === 'AND' || op === 'OR') {
      return combine(point(left), point(right), op === 'OR');
    }
    const comparisonValues = pointValues(expression);
    if (!comparisonValues) {
      return;
    }
    const { reference, constants } = comparisonValues;
    const slot = findColumnIndex(columns, reference);
    const column = columns[slot];
    if (!column || !distinctCount(column) || !constants.every(pointLiteral)) {
      return;
    }
    const values = new Set<string>();
    for (const constant of constants) {
      const value = compileExpression(constant, { columns: [], parameters })(
        [],
      );
      if (value === null) {
        continue;
      }
      // Use only comparisons whose equality keys agree across literal types.
      if (
        column.type === 'integer' ||
        column.type === 'bigint' ||
        column.type === 'decimal'
      ) {
        if (
          typeof value !== 'bigint' &&
          typeof value !== 'number' &&
          !(isDecimal(value) && value.scale <= maximumDecimalPrecision)
        ) {
          return;
        }
      } else if (
        (column.type !== 'string' && column.type !== 'boolean') ||
        typeof value !== column.type
      ) {
        return;
      }
      values.add(keyPart(value));
    }
    return { slot, values };
  }
  function* estimates(
    terms: readonly Expr[],
  ): Generator<PointDomain | number, void, unknown> {
    for (const term of terms) {
      if (term.type === 'binary' && term.op === 'AND') {
        yield* estimates([term.left, term.right]);
      } else {
        const like =
          term.type === 'binary' &&
          term.op === 'LIKE' &&
          term.right.type === 'string';
        const heuristic = like
          ? filterSelectivity.likePredicate
          : filterSelectivity.unknownPredicate;
        yield point(term) ??
          (useHeuristics ? heuristic : filterSelectivity.noHeuristic);
      }
    }
  }
  return filteredRows(rows, columns, estimates(predicates));
}
