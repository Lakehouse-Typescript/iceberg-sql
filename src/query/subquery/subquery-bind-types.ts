import type { Evaluate } from '../../expression/expression.ts';
import type {
  ComparisonOp, Expr, ExprRef, SelectFromStatement,
} from '../../parser/ast.ts';
import type { Relation, RowBatch } from '../../query-plan/plan.ts';
import type { PlanQuery, SubqueryKind } from './subquery-types.ts';
import type {
  ComparisonCoercion,
  HashKey,
  SqlRow,
} from '../../values/values.ts';

export interface RestrictedKey {
  readonly field: ExprRef;
  readonly index: number;
  readonly distinct: number;
}

export interface CorrelatedExecution {
  readonly kind: SubqueryKind;
  readonly keyCount: number;
  readonly unknownKeys: readonly boolean[];
  readonly outerKeys: readonly Evaluate[];
  readonly outerWidth: number;
  readonly predicate: readonly Evaluate[];
  readonly project: Evaluate | undefined;
  readonly comparison: ComparisonCoercion | undefined;
  readonly comparisonOperator: ComparisonOp | undefined;
  readonly differing: number | undefined;
  readonly hasAggregate: boolean;
  readonly grouped: boolean;
  readonly emptyGroup: boolean;
  readonly distinct: boolean;
  readonly resultWidth: number;
  readonly limit: number;
  readonly offset: number;
  readonly havingSlot: number | undefined;
  readonly restrictedKey: RestrictedKey | undefined;
  readonly original: Relation;
  readonly query: SelectFromStatement;
  readonly filters: readonly Expr[];
  readonly plan: PlanQuery;
}

export type Batches = AsyncIterable<RowBatch, unknown, unknown>;
export type KeyOf = (row: SqlRow) => HashKey | null;

export interface RowKeys {
  readonly singleKey: boolean;
  readonly inner: KeyOf;
  readonly outer: KeyOf;
}

