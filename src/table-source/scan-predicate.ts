import { invalidArgument, isInvalidValueError } from '../shared/errors.ts';
import { quoteSqlIdentifier } from '../shared/format.ts';
import { expressionType, findColumnIndex } from '../expression/expression.ts';
import type { ScopeColumn } from '../expression/expression.ts';
import type { BinaryOp, Expr, ExprRef } from '../parser/ast.ts';
import type { SqlRow, SqlValue } from '../values/values.ts';
import { comparable, literal } from './scan-literal.ts';
import type { Comparison, Literal } from './scan-literal.ts';
import { dateCastComparison, supportsDateCast } from './scan-date-cast.ts';
import { comparisonNulls, comparisonReference } from './scan-comparison.ts';

export type ScanPredicate =
  | { op: 'runtime'; evaluate: (row: unknown) => boolean }
  | { op: 'and' | 'or'; predicates: ScanPredicate[] }
  | { op: Comparison; column: readonly string[]; value: Literal }
  | { op: 'in'; column: readonly string[]; values: readonly Literal[] }
  | { op: 'is-null'; column: readonly string[] }
  | { op: 'not-null'; column: readonly string[] };

export type TranslatedPredicate =
  | { op: 'and' | 'or'; predicates: TranslatedPredicate[] }
  | { op: Comparison; column: readonly [string]; value: Literal }
  | { op: 'in'; column: readonly [string]; values: readonly Literal[] }
  | { op: 'is-null'; column: readonly [string] }
  | { op: 'not-null'; column: readonly [string] };

export type IcebergPredicate =
  | {
      op: 'runtime';
      evaluate: (row: Readonly<Record<string, unknown>>) => boolean;
    }
  | { op: 'and' | 'or'; predicates: IcebergPredicate[] }
  | Exclude<ScanPredicate, { op: 'runtime' | 'and' | 'or' }>;

type IcebergScanPredicate =
  | { op: 'and' | 'or'; predicates: IcebergScanPredicate[] }
  | Exclude<ScanPredicate, { op: 'runtime' | 'and' | 'or' }>;

export function requireIcebergPredicate(
  predicate: ScanPredicate,
): IcebergScanPredicate {
  if (predicate.op === 'runtime') {
    throw invalidArgument(
      'Runtime predicates cannot be passed to Iceberg tables',
    );
  }
  if ('predicates' in predicate) {
    return {
      op: predicate.op,
      predicates: predicate.predicates.map(requireIcebergPredicate),
    };
  }
  return predicate;
}

interface Translation {
  readonly predicate: TranslatedPredicate;
  readonly exact: boolean;
}

const comparisons: Partial<Record<BinaryOp, Comparison>> = {
  '=': 'eq',
  '!=': 'neq',
  '<': 'lt',
  '<=': 'lte',
  '>': 'gt',
  '>=': 'gte',
  'IS DISTINCT FROM': 'neq',
  'IS NOT DISTINCT FROM': 'eq',
};
const reversed: Record<Comparison, Comparison> = {
  eq: 'eq',
  neq: 'neq',
  lt: 'gt',
  lte: 'gte',
  gt: 'lt',
  gte: 'lte',
};
const opposite: Record<Comparison, Comparison> = {
  eq: 'neq',
  neq: 'eq',
  lt: 'gte',
  lte: 'gt',
  gt: 'lte',
  gte: 'lt',
};

function constant(
  columns: readonly ScopeColumn[],
  value: boolean,
): TranslatedPredicate | undefined {
  const [first] = columns;
  if (!first) {
    return;
  }
  const column: [string] = [first.name];
  return {
    op: value ? 'or' : 'and',
    predicates: [
      { op: 'is-null', column },
      { op: 'not-null', column },
    ],
  };
}

export function allRowsPredicate(
  columns: readonly ScopeColumn[],
): ScanPredicate {
  const predicate = constant(columns, true);
  if (!predicate) {
    throw invalidArgument(
      'A row mutation requires a table with at least one column',
    );
  }
  return predicate;
}

interface PredicateBinding {
  readonly parameters: SqlRow;
  readonly checkConstraint: boolean;
  readonly membershipValues?: ReadonlyMap<Expr, readonly SqlValue[]>;
  resolve(reference: ExprRef): ScopeColumn | undefined;
  known(value: boolean): Translation | undefined;
}

function exact(predicate: TranslatedPredicate): Translation {
  return { predicate, exact: true };
}

function passNull(
  predicate: TranslatedPredicate,
  column: readonly [string],
): TranslatedPredicate {
  return {
    op: 'or',
    predicates: [predicate, { op: 'is-null', column }],
  };
}

function translateTest(
  operation: Extract<Expr, { type: 'unary' }>['op'],
  scope: ScopeColumn | undefined,
  negate: boolean,
): Translation | undefined {
  if (!scope) {
    return;
  }
  const column: [string] = [scope.name];
  if (operation === 'IS NULL' || operation === 'IS NOT NULL') {
    const op = (operation === 'IS NULL') !== negate ? 'is-null' : 'not-null';
    return exact({ op, column });
  }
  if (
    scope.type !== 'boolean' ||
    !['IS TRUE', 'IS FALSE', 'IS NOT TRUE', 'IS NOT FALSE'].includes(
      operation,
    )
  ) {
    return;
  }
  const inverse = operation.includes('NOT') !== negate;
  const value = operation.endsWith('TRUE') !== inverse;
  const comparison: TranslatedPredicate = { op: 'eq', column, value };
  return exact(
    inverse
      ? { op: 'or', predicates: [comparison, { op: 'is-null', column }] }
      : comparison,
  );
}

function combineLogic(
  conjunction: boolean,
  left: Translation | undefined,
  right: Translation | undefined,
): Translation | undefined {
  if (left && right) {
    return {
      predicate: {
        op: conjunction ? 'and' : 'or',
        predicates: [left.predicate, right.predicate],
      },
      exact: left.exact && right.exact,
    };
  }
  const match = left ?? right;
  if (conjunction && match) {
    return { predicate: match.predicate, exact: false };
  }
}

function translateList(
  binding: PredicateBinding,
  reference: ExprRef,
  expressions: readonly Expr[],
  excluded: boolean,
): Translation | undefined {
  if (!binding.resolve(reference)) {
    return;
  }
  const values: SqlValue[] = [];
  for (const item of expressions) {
    const value = literal(item, binding.parameters);
    if (value === undefined) {
      return;
    }
    values.push(value);
  }
  return translateValues(
    binding, reference, values, excluded, expressions,
  );
}

function translateValues(
  binding: PredicateBinding,
  reference: ExprRef,
  inputs: readonly SqlValue[],
  excluded: boolean,
  expressions?: readonly Expr[],
): Translation | undefined {
  const scope = binding.resolve(reference);
  if (!scope) {
    return;
  }
  const column: [string] = [scope.name];
  const values: Literal[] = [];
  let hasNull = false;
  for (const [index, value] of inputs.entries()) {
    if (value === null) {
      hasNull = true;
      continue;
    }
    const expression = expressions?.[index];
    if (
      expression && losesPrecision(scope, expression, binding.parameters)
    ) {
      return;
    }
    const bound = comparable(scope, value, 'eq');
    if (bound === undefined) {
      return;
    }
    values.push(bound);
  }
  if (binding.checkConstraint && hasNull) {
    if (!excluded || !values.length) {
      return binding.known(true);
    }
    const inequalities = values.map(
      (value): TranslatedPredicate => ({ op: 'neq', column, value }),
    );
    return exact({
      op: 'or',
      predicates: [
        { op: 'is-null', column },
        { op: 'and', predicates: inequalities },
      ],
    });
  }
  if (excluded && hasNull) {
    return binding.known(false);
  }
  if (!values.length) {
    return binding.known(excluded);
  }
  if (!excluded) {
    const predicate: TranslatedPredicate = { op: 'in', column, values };
    return exact(
      binding.checkConstraint ? passNull(predicate, column) : predicate,
    );
  }
  const inequalities = values.map(
    (value): TranslatedPredicate => ({ op: 'neq', column, value }),
  );
  const predicate: TranslatedPredicate = binding.checkConstraint
    ? passNull({ op: 'and', predicates: inequalities }, column)
    : {
        op: 'and',
        predicates: [{ op: 'not-null', column }, ...inequalities],
      };
  return exact(predicate);
}

function losesPrecision(
  column: ScopeColumn,
  operand: Expr,
  parameters: SqlRow,
): boolean {
  return (
    (column.type === 'bigint' || column.type === 'decimal') &&
    expressionType(operand, { columns: [], parameters }) === 'double'
  );
}

function translateComparison(
  binding: PredicateBinding,
  node: Extract<Expr, { type: 'binary' }>,
  negate: boolean,
): Translation | undefined {
  let op = comparisons[node.op];
  if (!op) {
    return;
  }
  const nullSafe =
    node.op === 'IS DISTINCT FROM' || node.op === 'IS NOT DISTINCT FROM';
  const leftReference = comparisonReference(node.left);
  const swapped = !leftReference;
  const reference = leftReference ?? comparisonReference(node.right);
  if (!reference) {
    return;
  }
  const referenceExpression = swapped ? node.right : node.left;
  const scope = binding.resolve(reference);
  if (!scope || (referenceExpression.type === 'cast' &&
    !supportsDateCast(scope))) {
    return;
  }
  if (swapped) {
    op = reversed[op];
  }
  if (negate) {
    op = opposite[op];
  }
  const operand = swapped ? node.left : node.right;
  const value = literal(operand, binding.parameters);
  if (
    value === undefined ||
    losesPrecision(scope, operand, binding.parameters)
  ) {
    return;
  }
  const column: [string] = [scope.name];
  if (value === null) {
    return nullSafe
      ? exact({ op: op === 'eq' ? 'is-null' : 'not-null', column })
      : binding.known(binding.checkConstraint);
  }
  if (referenceExpression.type === 'cast') {
    const predicate = dateCastComparison(scope, value, op);
    return predicate && exact(comparisonNulls(
      predicate, column, op, nullSafe, binding.checkConstraint,
    ));
  }
  const bound = comparable(scope, value, op);
  if (bound === undefined) {
    return;
  }
  const comparison: TranslatedPredicate = { op, column, value: bound };
  return exact(comparisonNulls(
    comparison, column, op, nullSafe, binding.checkConstraint,
  ));
}

function translateNode(
  node: Expr,
  binding: PredicateBinding,
  negate: boolean,
): Translation | undefined {
  switch (node.type) {
    case 'boolean':
      return binding.known(node.value !== negate);
    case 'null':
      return binding.known(binding.checkConstraint);
    case 'ref': {
      const column = binding.resolve(node);
      if (column?.type !== 'boolean') {
        return;
      }
      const reference: [string] = [column.name];
      const comparison: TranslatedPredicate = {
        op: 'eq', column: reference, value: !negate,
      };
      return exact(
        binding.checkConstraint
          ? passNull(comparison, reference)
          : comparison,
      );
    }
    case 'unary':
      if (node.op === 'NOT') {
        return translateNode(node.operand, binding, !negate);
      }
      if (node.operand.type === 'ref') {
        return translateTest(node.op, binding.resolve(node.operand), negate);
      }
      return;
    case 'ternary':
      return translateNode(
        {
          type: 'binary',
          op: 'AND',
          left: {
            type: 'binary',
            op: '>=',
            left: node.value,
            right: node.lo,
          },
          right: {
            type: 'binary',
            op: '<=',
            left: node.value,
            right: node.hi,
          },
        },
        binding,
        (node.op === 'NOT BETWEEN') !== negate,
      );
    case 'binary':
      if (node.op === 'AND' || node.op === 'OR') {
        return combineLogic(
          (node.op === 'AND') !== negate,
          translateNode(node.left, binding, negate),
          translateNode(node.right, binding, negate),
        );
      }
      if (
        (node.op === 'IN' || node.op === 'NOT IN') &&
        node.left.type === 'ref' &&
        node.right.type === 'list'
      ) {
        return translateList(
          binding,
          node.left,
          node.right.expressions,
          (node.op === 'NOT IN') !== negate,
        );
      }
      if (
        node.op === 'IN' &&
        node.left.type === 'ref' &&
        binding.membershipValues?.has(node)
      ) {
        return translateValues(
          binding,
          node.left,
          binding.membershipValues.get(node) ?? [],
          negate,
        );
      }
      return translateComparison(binding, node, negate);
  }
}

export function translatePredicate(
  expression: Expr | undefined,
  columns: readonly ScopeColumn[],
  parameters: SqlRow,
  context: 'where' | 'check' = 'where',
  membershipValues?: ReadonlyMap<Expr, readonly SqlValue[]>,
): Translation | undefined {
  if (!expression) {
    return;
  }
  try {
    return translateNode(
      expression,
      {
        parameters,
        checkConstraint: context === 'check',
        ...(membershipValues !== undefined && { membershipValues }),
        resolve: (reference) => columns[findColumnIndex(columns, reference)],
        known(value) {
          const predicate = constant(columns, value);
          return predicate && exact(predicate);
        },
      },
      false,
    );
  } catch (error) {
    // Pushing even part of this filter can change which rows raise an error.
    if (!isInvalidValueError(error)) {
      throw error;
    }
  }
}

export function explainPredicate(predicate: ScanPredicate): string {
  if (predicate.op === 'runtime') {
    return '<residual predicate>';
  }
  if ('predicates' in predicate) {
    const join = ` ${predicate.op.toUpperCase()} `;
    return `(${predicate.predicates.map(explainPredicate).join(join)})`;
  }
  const column = predicate.column
    .map(quoteSqlIdentifier)
    .join('.');
  if (predicate.op === 'is-null') {
    return `${column} IS NULL`;
  }
  if (predicate.op === 'not-null') {
    return `${column} IS NOT NULL`;
  }
  const display = (value: Literal) =>
    typeof value === 'string'
      ? '"' + value.replaceAll('"', '""') + '"'
      : String(value);
  if (predicate.op === 'in') {
    return `${column} IN (${predicate.values.map(display).join(', ')})`;
  }
  const comparison = {
    eq: '=',
    neq: '<>',
    lt: '<',
    lte: '<=',
    gt: '>',
    gte: '>=',
  };
  return `${column} ${comparison[predicate.op]} ${display(predicate.value)}`;
}
