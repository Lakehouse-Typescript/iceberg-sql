import { rankColumnPartition } from 'spark-typescript/execution';
import {
  compileColumnExpression, findColumnAccess,
} from '../../expression/expression.ts';
import type { ScopeColumn } from '../../expression/expression.ts';
import { compileDecimalColumn } from '../aggregate/column-aggregate.ts';
import { orderKeys, rankingHeap } from '../../runtime/ordering.ts';
import type { OrderedRow } from '../../runtime/ordering.ts';
import { partitionColumnSource } from '../../iceberg/scan/table-source.ts';
import type { IcebergScanTable } from '../../table-source/source.ts';
import type { Expr, OrderBy } from '../../parser/ast.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';

export interface TopNPartitionInput {
  readonly columns: readonly ScopeColumn[];
  readonly parameters: SqlRow;
  readonly projections: readonly Expr[];
  readonly orderItems: readonly OrderBy[];
  readonly orderSlots: readonly number[];
  readonly capacity: number;
}

export async function run(
  batches: ReturnType<IcebergScanTable['scanColumns']>,
  input: TopNPartitionInput,
): Promise<OrderedRow[]> {
  const source = partitionColumnSource(input.columns, batches);
  const read = (expr: Expr) =>
    compileDecimalColumn(expr, input) ?? compileColumnExpression(expr, input);
  const projections = input.projections.map((expr) => ({
    read: read(expr),
    defer: expr.type === 'ref' &&
      findColumnAccess(input.columns, expr)?.path.length === 0,
  }));
  const keys = input.orderItems.map(({ by }, index) => {
    const slot = input.orderSlots[index];
    return slot !== undefined && slot >= 0 ? { slot } : { read: read(by) };
  });
  const order = orderKeys(input.orderItems, input);
  return rankColumnPartition<SqlValue>(
    source.scan({ columns: source.columns }),
    rankingHeap(order, input.capacity),
    projections,
    keys,
  );
}
