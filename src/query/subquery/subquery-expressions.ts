import { collectAggregates } from '../aggregate/aggregate.ts';
import { SqlError } from '../../shared/errors.ts';
import {
  columnAccess,
  expressionChildren,
  findColumnAccess,
  selectExpressions,
} from '../../expression/expression.ts';
import type { Evaluate, ScopeColumn } from '../../expression/expression.ts';
import type {
  ComparisonOp,
  Expr,
  ExprRef,
  SelectFromStatement,
  SelectStatement,
} from '../../parser/ast.ts';
import type { Correlation, Subquery } from './subquery-types.ts';
import { comparisonCoercion } from '../../values/values.ts';
import type { SqlRow } from '../../values/values.ts';

export function isQuery(
  expression:
    | {
        type: string;
      }
    | undefined,
): expression is SelectStatement {
  return (
    expression !== undefined &&
    (expression.type === 'select' ||
      expression.type === 'with' ||
      expression.type === 'values' ||
      expression.type === 'set' ||
      expression.type === 'ordered')
  );
}

function comparisonOperator(value: string): ComparisonOp {
  switch (value) {
    case '=':
    case '!=':
    case '<':
    case '<=':
    case '>':
    case '>=':
      return value;
    default:
      throw new SqlError(
        'INTERNAL_ERROR',
        `Invalid quantified subquery comparison: ${value}`,
      );
  }
}

export function referencedColumns(
  statement: SelectFromStatement,
): ExprRef[] {
  const result: ExprRef[] = [];
  function visit(expression: Expr): void {
    if (expression.type === 'ref') {
      result.push(expression);
    } else if (expression.type === 'select') {
      selectExpressions(expression, true).forEach(visit);
    } else if (expression.type === 'with') {
      for (const { statement: binding } of expression.bind) {
        visit(binding);
      }
      visit(expression.in);
    } else if (expression.type === 'values') {
      expression.values.forEach((row) => row.forEach(visit));
    } else if (expression.type === 'set') {
      visit(expression.left);
      visit(expression.right);
    } else if (expression.type === 'ordered') {
      visit(expression.source);
    } else {
      expressionChildren(expression).forEach(visit);
    }
  }
  selectExpressions(statement, true).forEach(visit);
  return result;
}

function staticTruth(expression: Expr): boolean | undefined {
  if (expression.type === 'boolean') {
    return expression.value;
  }
  if (expression.type === 'null') {
    return false;
  }
}

function visitConditionalChildren(
  expression: Expr,
  skipped: boolean,
  visit: (expression: Expr, skipped: boolean) => void,
): void {
  if (
    expression.type === 'binary' &&
    (expression.op === 'AND' || expression.op === 'OR')
  ) {
    visit(expression.left, skipped);
    const left = expression.left;
    const shortCircuits = left.type === 'boolean' &&
      left.value === (expression.op === 'OR');
    visit(expression.right, skipped || shortCircuits);
  } else if (expression.type === 'case' && !expression.value) {
    let pastMatch = skipped;
    for (const { when, value } of expression.whens) {
      visit(when, pastMatch);
      const truth = staticTruth(when);
      visit(value, pastMatch || truth === false);
      pastMatch ||= truth === true;
    }
    if (expression.else) {
      visit(expression.else, pastMatch);
    }
  } else if (
    expression.type === 'call' && expression.function.name === 'if' &&
    expression.args.length === 3
  ) {
    const [condition, yes, no] = expression.args;
    if (condition && yes && no) {
      const truth = staticTruth(condition);
      visit(condition, skipped);
      visit(yes, skipped || truth === false);
      visit(no, skipped || truth === true);
    }
  } else {
    expressionChildren(expression).forEach((child) => visit(child, skipped));
  }
}

export function collect(statement: SelectFromStatement): Subquery[] {
  const result: Subquery[] = [];
  function visit(expression: Expr, skipped = false): void {
    if (
      expression.type === 'call' &&
      expression.function.name === 'exists' &&
      expression.args.length === 1 &&
      isQuery(expression.args[0])
    ) {
      result.push({
        expression,
        statement: expression.args[0],
        kind: 'exists',
        skipped,
      });
    } else if (
      expression.type === 'binary' &&
      (expression.op === 'IN' || expression.op === 'NOT IN') &&
      isQuery(expression.right)
    ) {
      visit(expression.left, skipped);
      result.push({
        expression,
        statement: expression.right,
        kind: expression.op,
        operand: expression.left,
        skipped,
      });
    } else if (
      expression.type === 'binary' &&
      expression.quantifier &&
      isQuery(expression.right)
    ) {
      visit(expression.left, skipped);
      result.push({
        expression,
        statement: expression.right,
        kind: expression.quantifier,
        operand: expression.left,
        comparison: comparisonOperator(expression.op),
        skipped,
      });
    } else if (isQuery(expression)) {
      result.push({
        expression,
        statement: expression,
        kind: 'scalar',
        skipped,
      });
    } else {
      visitConditionalChildren(expression, skipped, visit);
    }
  }
  selectExpressions(statement, true).forEach((expression) => visit(expression));
  return result;
}

export function refs(expression: Expr): ExprRef[] {
  return expression.type === 'ref'
    ? [expression]
    : expressionChildren(expression).flatMap(refs);
}

export function correlation(
  left: Expr,
  right: Expr,
  local: readonly ScopeColumn[],
  outer: readonly ScopeColumn[],
): Correlation | undefined {
  const leftRefs = refs(left),
    rightRefs = refs(right);
  if (!leftRefs.length || !rightRefs.length) {
    return;
  }
  const localOnly = (references: readonly ExprRef[]) =>
    references.every((ref) => findColumnAccess(local, ref));
  const outerOnly = (references: readonly ExprRef[]) =>
    references.every(
      (ref) => !findColumnAccess(local, ref) && findColumnAccess(outer, ref),
    );
  if (localOnly(leftRefs) && outerOnly(rightRefs)) {
    return { inner: left, outer: right };
  }
  if (localOnly(rightRefs) && outerOnly(leftRefs)) {
    return { inner: right, outer: left };
  }
}

export function outerKeyPredicate(
  key: ExprRef,
  read: Evaluate,
  rows: readonly SqlRow[],
  maximum: number,
): Expr | undefined {
  const values = new Set<string>();
  for (const row of rows) {
    const value = read(row);
    if (value === null) {
      continue;
    }
    if (
      typeof value !== 'bigint' &&
      (typeof value !== 'number' || !Number.isSafeInteger(value))
    ) {
      return;
    }
    values.add(String(value));
    if (values.size > maximum) {
      return;
    }
  }
  return values.size
    ? {
        type: 'binary',
        op: 'IN',
        left: key,
        right: {
          type: 'list',
          expressions: Array.from(values, (value) => ({
            type: 'integer',
            value,
          })),
        },
      }
    : { type: 'boolean', value: false };
}

export function aggregateOrder(statement: SelectFromStatement) {
  return statement.orderBy?.filter(
    ({ by }) => collectAggregates([by]).length > 0,
  );
}

export function hasProjectionAggregate(
  statement: SelectFromStatement,
): boolean {
  return (
    collectAggregates(statement.columns.map(({ expr }) => expr)).length > 0
  );
}

export function differingColumn(
  residual: readonly Expr[],
  inner: readonly ScopeColumn[],
  outer: readonly ScopeColumn[],
): number | undefined {
  if (residual.length !== 1) {
    return undefined;
  }
  const [test] = residual;
  if (
    !test ||
    test.type !== 'binary' ||
    test.op !== '!=' ||
    test.left.type !== 'ref' ||
    test.right.type !== 'ref'
  ) {
    return undefined;
  }
  const left = findColumnAccess(inner, test.left);
  const right = findColumnAccess(inner, test.right);
  const witness = left ?? right;
  if (!witness || (left && right) || witness.path.length) {
    return;
  }
  const probe = columnAccess(outer, left ? test.right : test.left);
  if (probe.path.length) {
    return;
  }
  const leftType = witness.column.type,
    rightType = probe.column.type;
  if (leftType !== rightType && comparisonCoercion([leftType, rightType])) {
    return;
  }
  return probe.index;
}
