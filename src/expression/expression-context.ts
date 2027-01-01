import { invalidArgument, SqlError } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import type { DecimalType } from '../values/decimal-type.ts';
import type { Evaluate, ScopeColumn } from './expression-columns.ts';
import type { IcebergFieldType } from '../table-source/source.ts';
import type { Expr } from '../parser/ast.ts';
import type { SqlRow, SqlType, SqlValue } from '../values/values.ts';

export interface ExpressionContext {
  readonly columns: readonly ScopeColumn[];
  readonly parameters: SqlRow;
  readonly useDistinctStatistics?: boolean | undefined;
  readonly maxStringLength?: number | undefined;
  readonly computed?: ReadonlyMap<Expr, Evaluate>;
  readonly subqueries?: ReadonlyMap<Expr, SubqueryExpression>;
  readonly referenceTypes?: ReadonlyMap<Expr, SqlType>;
  readonly referenceFieldTypes?: ReadonlyMap<Expr, IcebergFieldType>;
}

export interface SubqueryExpression {
  readonly type: SqlType;
  readonly fieldType?: IcebergFieldType | undefined;
  readonly operand?: Expr | undefined;
  readonly outerExpressions: readonly Expr[];
  /** A bound, synchronous lookup with no operand subqueries. */
  readonly inlineLookup?: boolean;
  membershipValues?(): readonly SqlValue[] | undefined;
  bind?(signal?: AbortSignal, outerRows?: readonly SqlRow[]): Promise<void>;
  compile(context: ExpressionContext): Evaluate;
  prepare(row: SqlRow, context: ExpressionContext): Promise<SqlValue>;
}

export type Compile<Input> = (expression: Expr) => Evaluate<Input>;
export type TypeOf = (expression: Expr) => SqlType;
export type DecimalTypeOf = (expression: Expr) => DecimalType | undefined;

export function parameter(name: string, parameters: SqlRow): SqlValue {
  const index = Number(name.replace(/^\$/, '')) - 1;
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= parameters.length
  ) {
    throw new SqlError('MISSING_PARAMETER', `Missing SQL parameter ${name}`);
  }
  const value = requireValue(
    parameters[index], 'Missing SQL parameter ' + name, 'MISSING_PARAMETER',
  );
  if (value instanceof Date) {
    throw invalidArgument(
      `Use date() or timestamp() for SQL parameter ${name}`,
    );
  }
  return value;
}
