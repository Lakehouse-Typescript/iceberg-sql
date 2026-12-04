import { SqlError } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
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
      required.add(requireValue(columns[index], 'Missing resolved column'));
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
  return {
    preserved: requireValue(preserved, 'Missing preserved join input'),
    fanout: requireValue(fanout, 'Missing fanout join input'),
    dimension: requireValue(dimension, 'Missing dimension join input'),
    innerJoin,
    outerJoin,
  };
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

function columnForReference(
  columns: readonly ScopeColumn[],
  reference: ExprRef,
): ScopeColumn | undefined {
  try {
    const index = findColumnIndex(columns, reference);
    return index < 0 ? undefined : columns[index];
  } catch (error) {
    if (error instanceof SqlError) {
      return;
    }
    throw error;
  }
}

function bindJoinReferences(
  join: Join & { on: Expr },
  original: readonly ScopeColumn[],
  reordered: readonly ScopeColumn[],
): (Join & { on: Expr }) | undefined {
  const on = structuredClone(join.on);
  let valid = true;
  const bind = (expression: Expr): void => {
    if (!valid) {
      return;
    }
    if (expression.type === 'ref') {
      const column = columnForReference(original, expression);
      if (!column) {
        valid = false;
        return;
      }
      if (columnForReference(reordered, expression) === column) {
        return;
      }
      if (expression.table || !column.qualifier) {
        valid = false;
        return;
      }
      const qualified: ExprRef = {
        ...expression,
        table: {
          name: column.qualifier,
          ...(column.namespace !== undefined && {
            schema: column.namespace,
          }),
        },
      };
      if (columnForReference(reordered, qualified) !== column) {
        valid = false;
        return;
      }
      expression.table = qualified.table;
      return;
    }
    if (
      ['select', 'with', 'values', 'set', 'ordered'].includes(
        expression.type,
      )
    ) {
      valid = false;
      return;
    }
    expressionChildren(expression).forEach(bind);
  };
  bind(on);
  return valid ? { ...join, on } : undefined;
}

export function applyOuterDimensionBeforeFanout(
  sources: readonly From[],
  inputs: readonly Relation[],
  parameters: SqlRow,
  statement: SelectFromStatement,
  maxStringLength: number,
): Relation | undefined {
  const candidate = outerDimensionCandidate(sources, inputs, statement);
  if (!candidate) {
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
  const originalJoinColumns = [...preserved.columns, ...fanout.columns];
  const originalOuterColumns = [
    ...originalJoinColumns,
    ...dimension.columns,
  ];
  const statementReferences = referencedColumns({
    ...statement,
    from: undefined,
  });
  const reorderedFinalColumns = [
    ...preserved.columns,
    ...dimension.columns,
    ...fanout.columns,
  ];
  const boundInnerJoin = bindJoinReferences(
    innerJoin,
    originalJoinColumns,
    reorderedFinalColumns,
  );
  const boundOuterJoin = bindJoinReferences(
    outerJoin,
    originalOuterColumns,
    preservedDimensionColumns,
  );
  if (
    !boundInnerJoin || !boundOuterJoin ||
    !referencesUseColumns(statementReferences, originalOuterColumns)
  ) {
    return;
  }
  const requiredPreservedDimension = requiredColumns(
    [
      ...statementReferences,
      ...collectJoinReferences(boundInnerJoin),
      ...collectJoinReferences(boundOuterJoin),
    ],
    preservedDimensionColumns,
  );
  let preservedDimension: Relation;
  try {
    preservedDimension = explicitJoin(
      preserved,
      dimension,
      boundOuterJoin,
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
    boundInnerJoin,
    parameters,
    requiredFinal,
    maxStringLength,
  );
}

function collectJoinReferences(join: Join & { on: Expr }): ExprRef[] {
  const references: ExprRef[] = [];
  collectReferences(join.on, references);
  return references;
}
