import { countJoinColumns, packJoinedCounts } from 'spark-typescript/execution';
import type { GroupedCounts } from 'spark-typescript/execution';
import {
  columnAccess,
  compileExpression,
  expressionReferences,
} from '../../expression/expression.ts';
import type { ScopeColumn } from '../../expression/expression.ts';
import { partitionColumnSource } from '../../iceberg/scan/table-source.ts';
import type { IcebergScanTable } from '../../table-source/source.ts';
import type { Expr } from '../../parser/ast.ts';
import { hashKey, truth } from '../../values/values.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';
import { requireValue } from '../../shared/require-value.ts';
import { maxGroupedCountMapEntries } from './join-policy.ts';

export const groupedCountWorker = import.meta.url?.startsWith('file:')
  ? new URL(
      import.meta.url.endsWith('.ts')
        ? './grouped-count.ts' : './grouped-count.js',
      import.meta.url,
    )
  : undefined;

export interface GroupedCountInput {
  readonly columns: readonly ScopeColumn[];
  readonly key: number;
  readonly value: number;
  readonly conditions: readonly Expr[];
  readonly parameters: SqlRow;
  readonly maxStringLength?: number | undefined;
}

export type { GroupedCounts };

export async function run(
  batches: ReturnType<IcebergScanTable['scanColumns']>,
  input: GroupedCountInput,
): Promise<GroupedCounts | undefined> {
  const source = partitionColumnSource(input.columns, batches);
  const tests = input.conditions.map((expr) =>
    compileExpression(expr, input),
  );
  const filterFields = new Set<number>();
  for (const expression of input.conditions) {
    for (const reference of expressionReferences(expression)) {
      filterFields.add(columnAccess(input.columns, reference).index);
    }
  }
  const slots = [...filterFields];
  const record: SqlValue[] = [];
  const counts = await countJoinColumns(
    source.scan({ columns: source.columns }), input.key, input.value, hashKey,
    ({ vectors }) => {
      const selected = slots.map((slot) => ({
        slot,
        vector: requireValue(vectors[slot],
          'Missing grouped count filter column'),
      }));
      return (row) => {
        for (const { slot, vector } of selected) {
          record[slot] = vector.get(row);
        }
        return tests.every((test) => truth(test(record)) === true);
      };
    },
    requireValue, { maxKeys: maxGroupedCountMapEntries },
  );
  return counts && packJoinedCounts(counts);
}

export function transfer(result?: GroupedCounts): ArrayBuffer[] {
  return result ? [result.keys.buffer, result.counts.buffer] : [];
}
