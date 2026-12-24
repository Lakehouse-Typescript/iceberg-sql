import {
  createSorter, type OrderedRow as Ordered,
} from 'spark-typescript/execution/spill';
import { compileExpression } from '../expression/expression.ts';
import type { Evaluate, ExpressionContext } from '../expression/expression.ts';
import type { OrderBy } from '../parser/ast.ts';
import { compare } from '../values/values.ts';
import type { SqlRow, SqlValue } from '../values/values.ts';
import { requireValue } from '../shared/require-value.ts';
import { rowBytes } from './working-memory.ts';
import { spillPolicy } from './sqlite-spill.ts';
import { SqlLimitError } from './limits.ts';

export { sortInterruptibly } from 'spark-typescript/execution';

export interface OrderKey {
  readonly evaluate: Evaluate;
  readonly direction: 1 | -1;
  readonly nullsFirst: boolean;
}

export function orderKey(
  { order, nulls }: Pick<OrderBy, 'order' | 'nulls'>,
  evaluate: Evaluate,
): OrderKey {
  return {
    evaluate,
    direction: order === 'DESC' ? -1 : 1,
    nullsFirst: nulls === 'FIRST' || (nulls === undefined && order !== 'DESC'),
  };
}

export function orderKeys(
  items: readonly OrderBy[],
  context: ExpressionContext,
): OrderKey[] {
  return items.map((item) =>
    orderKey(item, compileExpression(item.by, context)),
  );
}

export function compareKey(
  a: SqlValue,
  b: SqlValue,
  { direction, nullsFirst }: OrderKey,
): number {
  if (a === null || b === null) {
    if (a === b) {
      return 0;
    }
    if ((a === null) === nullsFirst) {
      return -1;
    }
    return 1;
  }
  return compare(a, b) * direction;
}

export function compareOrder(
  left: SqlRow,
  right: SqlRow,
  order: readonly OrderKey[],
): number {
  let index = 0;
  for (const key of order) {
    const comparison = compareKey(
      requireValue(left[index], 'Missing left order key'),
      requireValue(right[index], 'Missing right order key'),
      key,
    );
    if (comparison) {
      return comparison;
    }
    index++;
  }
  return 0;
}

export function orderCapacity(limit: number, offset: number): number {
  return Number.isSafeInteger(limit + offset) ? limit + offset : Infinity;
}

export type OrderedRow = Ordered<SqlValue>;

export const { rankingHeap, sortRows } = createSorter<SqlValue, OrderKey>({
  compareOrder,
  rowBytes,
  spill: spillPolicy,
  isMemoryLimit: (error) => error instanceof SqlLimitError,
});
