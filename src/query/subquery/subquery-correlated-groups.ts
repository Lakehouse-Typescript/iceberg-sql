import { isGroupingClause } from '../../parser/ast.ts';
import type {
  Expr,
  GroupBy,
  GroupingItem,
  SelectFromStatement,
} from '../../parser/ast.ts';
import type { Relation } from '../../query-plan/plan.ts';
import { outputColumn } from '../../query-plan/output-column.ts';
import { requireValue } from '../../shared/require-value.ts';
import type { ExpressionContext } from '../../expression/expression.ts';
import type { Resolver } from './subquery-types.ts';

function groupingItemHasEmptySet(item: GroupingItem): boolean {
  if (!isGroupingClause(item)) {
    return false;
  }
  if (item.type === 'rollup' || item.type === 'cube') {
    return true;
  }
  return item.type === 'grouping-sets'
    ? item.items.some(groupingItemHasEmptySet)
    : item.items.every(groupingItemHasEmptySet);
}

export function groupingHasEmptySet(groupBy: GroupBy | undefined): boolean {
  return !groupBy || (
    !groupBy.columns?.length &&
    groupBy.items.every(groupingItemHasEmptySet)
  );
}

export function projectedColumns(
  keys: readonly Expr[],
  actual: SelectFromStatement['columns'],
  references: readonly Expr[],
  having: Expr | undefined,
) {
  const columns: SelectFromStatement['columns'] = keys.map((expr) => ({
    expr,
  }));
  if (having) {
    const whenPassed = (value: Expr): Expr => ({
      type: 'case', whens: [{ when: having, value }],
    });
    for (const item of actual) {
      columns.push({ ...item, expr: whenPassed(item.expr) });
    }
    const havingSlot = columns.length;
    columns.push({ expr: whenPassed({ type: 'boolean', value: true }) });
    return { columns, havingSlot };
  }
  columns.push(...actual, ...references.map((expr) => ({ expr })));
  if (!columns.length) {
    columns.push({ expr: { type: 'integer', value: '1' } });
  }
  return { columns, havingSlot: undefined };
}

function resultColumn(
  relation: Relation,
  index: number,
  deferred: Expr | undefined,
  context: ExpressionContext,
) {
  return deferred
    ? outputColumn('', deferred, context)
    : requireValue(relation.columns[index], 'Missing subquery slot');
}

export function correlatedOutput(
  isExists: boolean,
  ungrouped: Relation | undefined,
  grouped: Relation,
  keyCount: number,
  deferred: Expr | undefined,
  context: ExpressionContext,
) {
  if (!isExists) {
    return ungrouped
      ? resultColumn(ungrouped, 0, undefined, context)
      : resultColumn(grouped, keyCount, deferred, context);
  }
}

export function resolvedExists(
  relation: Relation,
  outerExpressions: readonly Expr[],
  value = true,
): Resolver {
  return {
    type: 'boolean',
    outerExpressions,
    plan: {
      operator: 'Correlated exists',
      detail: 'Ungrouped aggregate',
      inputs: [relation.plan],
    },
    async bind() {
      return () => value;
    },
  };
}

