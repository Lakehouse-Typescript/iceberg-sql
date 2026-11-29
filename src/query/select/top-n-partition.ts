import { compileColumnExpression } from '../../expression/expression.ts';
import type { ColumnCursor, ScopeColumn } from '../../expression/expression.ts';
import { compileDecimalColumn } from '../aggregate/column-aggregate.ts';
import { orderKeys, rankingHeap } from '../../runtime/ordering.ts';
import type { OrderedRow } from '../../runtime/ordering.ts';
import { partitionColumnSource } from '../../iceberg/scan/table-source.ts';
import type { IcebergScanTable } from '../../table-source/source.ts';
import type { Expr, OrderBy } from '../../parser/ast.ts';
import type { SqlRow } from '../../values/values.ts';
import { requireValue } from '../../shared/require-value.ts';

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
  const projections = input.projections.map(read);
  const keys = input.orderItems.map(({ by }, index) => {
    const slot = input.orderSlots[index];
    if (slot !== undefined && slot >= 0) {
      return (_cursor: ColumnCursor, row: SqlRow) =>
        requireValue(row[slot], 'Missing projected order key');
    }
    return read(by);
  });
  const order = orderKeys(input.orderItems, input);
  const ranked = rankingHeap(order, input.capacity);
  let position = 0;
  for await (const { vectors, rowCount } of source.scan({
    columns: source.columns,
  })) {
    const cursor: ColumnCursor = { vectors, index: 0 };
    for (; cursor.index < rowCount; cursor.index++) {
      const row = projections.map((evaluate) => evaluate(cursor));
      ranked.add(
        row,
        keys.map((evaluate) => evaluate(cursor, row)),
        position++,
      );
    }
  }
  return ranked.sorted();
}
