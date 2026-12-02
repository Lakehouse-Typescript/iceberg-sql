import type { Evaluate } from '../../expression/expression.ts';
import type { PlanStep, Relation } from '../../query-plan/plan.ts';
import type { IcebergFieldType } from '../../table-source/source.ts';
import type { Expr, SelectStatement } from '../../parser/ast.ts';
import type { SqlRow, SqlType, SqlValue } from '../../values/values.ts';

export type SubqueryKind = 'scalar' | 'exists' | 'IN' | 'NOT IN';

export interface Subquery {
  readonly expression: Expr;
  readonly statement: SelectStatement;
  readonly kind: SubqueryKind;
  readonly operand?: Expr;
  readonly skipped: boolean;
}

export type BoundSubquery = (
  row: SqlRow,
  operand?: Evaluate,
) => SqlValue | Promise<SqlValue>;

export interface Resolver {
  readonly plan: PlanStep;
  readonly type: SqlType;
  readonly fieldType?: IcebergFieldType | undefined;
  readonly outerExpressions?: readonly Expr[];
  readonly usesOuterKeySet?: boolean;
  integerKeys?(): readonly (number | bigint)[] | undefined;
  bind(
    signal?: AbortSignal,
    outerRows?: readonly SqlRow[],
  ): Promise<BoundSubquery>;
}

export type PlanQuery = (
  statement: SelectStatement,
  includeEmptyAggregate?: boolean,
  drainsInput?: boolean,
) => Relation;

export interface Correlation {
  readonly inner: Expr;
  readonly outer: Expr;
}
