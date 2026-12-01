import { SqlError } from '../shared/errors.ts';
import type {
  Expr,
  ExprRef,
  From,
  Join,
  SelectFromStatement,
} from '../parser/ast.ts';
import {
  expressionChildren,
  findColumnIndex,
} from '../expression/expression.ts';
import type { ScopeColumn } from '../expression/expression.ts';
import { explicitJoin } from '../query/join/join.ts';
import type { Relation } from '../query-plan/plan.ts';
import { referencedColumns } from '../query/subquery/subquery.ts';
import type { SqlRow } from '../values/values.ts';

interface OuterDimensionCandidate {
  readonly preserved: Relation;
  readonly fanout: Relation;
  readonly dimension: Relation;
  readonly innerJoin: Join & { on: Expr };
  readonly outerJoin: Join & { on: Expr };
}

function collectReferences(expression: Expr, output: ExprRef[]): void {
  if (expression.type === 'ref') {
    output.push(expression);
    return;
  }
  expressionChildren(expression).forEach((child) =>
    collectReferences(child, output),
  );
}

function requiredColumns(
  references: readonly ExprRef[],
  columns: readonly ScopeColumn[],
): Set<ScopeColumn> {
  const required = new Set<ScopeColumn>();
  for (const reference of references) {
    const index = findColumnIndex(columns, reference);
    if (index >= 0) {
      const column = columns[index];
      if (column) {
        required.add(column);
      }
    }
  }
  return required;
}

function hasSelectStar(statement: SelectFromStatement): boolean {
  return statement.columns.some(
    ({ expr }) => expr.type === 'ref' && expr.name === '*',
  );
}

function isExplicitJoin(
  join: Join | undefined,
  type: 'INNER JOIN' | 'LEFT JOIN',
): join is Join & { on: Expr } {
  return Boolean(
    join &&
      join.type === type &&
      join.on &&
      !join.using &&
      !join.natural,
  );
}

function outerDimensionCandidate(
  sources: readonly From[],
  inputs: readonly Relation[],
  statement: SelectFromStatement,
): OuterDimensionCandidate | undefined {
  if (
    sources.length !== 3 ||
    inputs.length !== 3 ||
    sources[0]?.join ||
    hasSelectStar(statement)
  ) {
    return;
  }
  const innerJoin = sources[1]?.join;
  const outerJoin = sources[2]?.join;
  if (
    !isExplicitJoin(innerJoin, 'INNER JOIN') ||
    !isExplicitJoin(outerJoin, 'LEFT JOIN')
  ) {
    return;
  }
  const [preserved, fanout, dimension] = inputs;
  if (!preserved || !fanout || !dimension) {
    return;
  }
  return { preserved, fanout, dimension, innerJoin, outerJoin };
}

function referencesUseColumns(
  expressions: readonly Expr[],
  columns: readonly ScopeColumn[],
): boolean {
  const references = expressions.flatMap((expression) => {
    const collected: ExprRef[] = [];
    collectReferences(expression, collected);
    return collected;
  });
  try {
    return references.every(
      (reference) => findColumnIndex(columns, reference) >= 0,
    );
  } catch (error) {
    if (error instanceof SqlError) {
      return false;
    }
    throw error;
  }
}

function canReorder(candidate: OuterDimensionCandidate): boolean {
  const { preserved, fanout, dimension, innerJoin, outerJoin } = candidate;
  return referencesUseColumns(
    [innerJoin.on],
    [...preserved.columns, ...fanout.columns],
  ) && referencesUseColumns(
    [outerJoin.on],
    [...preserved.columns, ...dimension.columns],
  );
}

export function applyOuterDimensionBeforeFanout(
  sources: readonly From[],
  inputs: readonly Relation[],
  parameters: SqlRow,
  statement: SelectFromStatement,
  maxStringLength: number,
): Relation | undefined {
  const candidate = outerDimensionCandidate(sources, inputs, statement);
  if (!candidate || !canReorder(candidate)) {
    return;
  }
  const {
    preserved,
    fanout,
    dimension,
    innerJoin,
    outerJoin,
  } = candidate;
  const preservedDimensionColumns = [
    ...preserved.columns,
    ...dimension.columns,
  ];
  const statementReferences = referencedColumns({
    ...statement,
    from: undefined,
  });
  const requiredPreservedDimension = requiredColumns(
    [
      ...statementReferences,
      ...collectJoinReferences(innerJoin),
      ...collectJoinReferences(outerJoin),
    ],
    preservedDimensionColumns,
  );
  let preservedDimension: Relation;
  try {
    preservedDimension = explicitJoin(
      preserved,
      dimension,
      outerJoin,
      parameters,
      requiredPreservedDimension,
      maxStringLength,
    );
  } catch (error) {
    if (error instanceof SqlError) {
      return;
    }
    throw error;
  }
  let requiredFinal: Set<ScopeColumn>;
  try {
    requiredFinal = requiredColumns(
      statementReferences,
      [...preservedDimension.columns, ...fanout.columns],
    );
  } catch (error) {
    if (error instanceof SqlError) {
      return;
    }
    throw error;
  }
  return explicitJoin(
    preservedDimension,
    fanout,
    innerJoin,
    parameters,
    requiredFinal,
    maxStringLength,
  );
}

function collectJoinReferences(join: Join): ExprRef[] {
  const references: ExprRef[] = [];
  collectReferences(join.on ?? { type: 'null' }, references);
  return references;
}
