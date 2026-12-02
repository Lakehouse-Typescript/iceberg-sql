import { SqlError } from '../shared/errors.ts';
import type { Expr, From, SelectFromStatement } from '../parser/ast.ts';
import {
  expressionChildren,
  findColumnAccess,
} from '../expression/expression.ts';
import type { ScopeColumn } from '../expression/expression.ts';
import type { Relation } from '../query-plan/plan.ts';
import { referencedColumns } from '../query/subquery/subquery.ts';

export function requiredJoinColumns(
  statement: SelectFromStatement,
  columns: readonly ScopeColumn[],
  sources: readonly From[],
  inputs: readonly Relation[],
  joinIndex: number,
): ReadonlySet<ScopeColumn> | undefined {
  if (
    statement.columns.some(
      ({ expr }) => expr.type === 'ref' && expr.name === '*',
    )
  ) {
    return;
  }
  const references = referencedColumns({ ...statement, from: undefined });
  const collect = (expression: Expr) => {
    if (expression.type === 'ref') {
      references.push(expression);
      return;
    }
    expressionChildren(expression).forEach(collect);
  };
  for (let index = joinIndex + 1; index < sources.length; index++) {
    const source = sources[index];
    const join = source?.join;
    if (!join) {
      break;
    }
    if (join.on) {
      collect(join.on);
    }
    for (const column of join.using ?? []) {
      references.push({ type: 'ref', name: column.name });
    }
    if (join.natural) {
      for (const column of inputs[index]?.columns ?? []) {
        references.push({ type: 'ref', name: column.name });
      }
    }
  }
  const required = new Set<ScopeColumn>();
  for (const reference of references) {
    try {
      const access = findColumnAccess(columns, reference);
      const column = access && columns[access.index];
      if (column) {
        required.add(column);
      }
    } catch (error) {
      if (error instanceof SqlError && error.sqlCode === 'AMBIGUOUS_COLUMN') {
        return new Set(columns);
      }
      throw error;
    }
  }
  return required;
}
