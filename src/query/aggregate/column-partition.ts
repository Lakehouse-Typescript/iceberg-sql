import { SqlError } from '../../shared/errors.ts';
import { collectAggregates, prepareAggregation } from './aggregate.ts';
import { prepareColumnAggregation } from './column-aggregate.ts';
import type {
  ColumnAggregateInput,
  ColumnGroup,
  GroupedRowCounts,
  OrderedColumnGroups,
} from './column-aggregate.ts';
import { compileExpression } from '../../expression/expression.ts';
import { partitionColumnSource } from '../../iceberg/scan/table-source.ts';
import type { IcebergScanTable } from '../../table-source/source.ts';
import type { Expr } from '../../parser/ast.ts';
import { maxColumnPartitionGroups } from './aggregate-policy.ts';

export interface OrderedColumnInput {
  readonly aggregation: ColumnAggregateInput;
  readonly having: Expr;
}

export interface GroupedRowCountInput {
  readonly aggregation: ColumnAggregateInput;
  readonly groupCounts: true;
}

export async function run(
  batches: ReturnType<IcebergScanTable['scanColumns']>,
  job: ColumnAggregateInput | OrderedColumnInput | GroupedRowCountInput,
): Promise<
  ColumnGroup[] | OrderedColumnGroups | GroupedRowCounts | undefined
> {
  const input = 'aggregation' in job ? job.aggregation : job;
  const source = partitionColumnSource(input.columns, batches);
  const aggregate = prepareColumnAggregation(input.keys, input.calls, input);
  if (!aggregate) {
    throw new SqlError(
      'INTERNAL_ERROR',
      'Column partition could not bind the aggregate',
    );
  }
  if ('groupCounts' in job) {
    return aggregate.groupedCounts?.partial(
      source.scan({ columns: source.columns }),
    );
  }
  if ('having' in job && aggregate.ordered) {
    const grouping = {
      keys: input.keys,
      positions: new Map<string, number>(),
      visibleKeyCount: input.keys.length,
    };
    const { context } = prepareAggregation(
      grouping,
      [...input.calls, ...collectAggregates([job.having])],
      input,
    );
    return aggregate.ordered.reduce(
      source.scan({ columns: source.columns }),
      compileExpression(job.having, context),
    );
  }
  return aggregate.accumulate(
    source.scan({ columns: source.columns }),
    undefined,
    maxColumnPartitionGroups,
  );
}

export function transfer(
  result?: ColumnGroup[] | OrderedColumnGroups | GroupedRowCounts,
): ArrayBuffer[] {
  if (!result || !('rowCounts' in result)) {
    return [];
  }
  const buffers = [result.rowCounts.buffer];
  for (const { values, indices } of result.columns) {
    if (ArrayBuffer.isView(values) && values.buffer instanceof ArrayBuffer) {
      buffers.push(values.buffer);
    }
    if (indices) {
      buffers.push(indices.buffer);
    }
  }
  return buffers;
}
