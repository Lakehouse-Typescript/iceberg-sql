import {
  columnAccess,
  compileExpression,
  expressionChildren,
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
  ? new URL(import.meta.url)
  : undefined;

export interface GroupedCountInput {
  readonly columns: readonly ScopeColumn[];
  readonly key: number;
  readonly value: number;
  readonly conditions: readonly Expr[];
  readonly parameters: SqlRow;
  readonly maxStringLength?: number | undefined;
}

export interface GroupedCounts {
  readonly keys: BigInt64Array<ArrayBuffer>;
  readonly counts: Float64Array<ArrayBuffer>;
}

export async function run(
  batches: ReturnType<IcebergScanTable['scanColumns']>,
  input: GroupedCountInput,
): Promise<GroupedCounts | undefined> {
  const source = partitionColumnSource(input.columns, batches);
  const tests = input.conditions.map((expr) =>
    compileExpression(expr, input),
  );
  const filterFields = new Set<number>();
  function references(expr: Expr): void {
    if (expr.type === 'ref') {
      filterFields.add(columnAccess(input.columns, expr).index);
    } else {
      expressionChildren(expr).forEach(references);
    }
  }
  input.conditions.forEach(references);
  const slots = [...filterFields];
  const record: SqlValue[] = [];
  const counts = new Map<number | bigint, number>();
  for await (const { rowCount, vectors } of source.scan({
    columns: source.columns,
  })) {
    const key = requireValue(vectors[input.key], 'Missing grouped count key');
    const value = requireValue(
      vectors[input.value],
      'Missing grouped count value',
    );
    const selected = slots.map((slot) => ({
      slot,
      vector: requireValue(
        vectors[slot],
        'Missing grouped count filter column',
      ),
    }));
    for (let row = 0; row < rowCount; row++) {
      const group = key.get(row);
      if (group === null || value.get(row) === null) {
        continue;
      }
      for (const { slot, vector } of selected) {
        record[slot] = vector.get(row);
      }
      if (
        tests.length &&
        !tests.every((test) => truth(test(record)) === true)
      ) {
        continue;
      }
      const identity = hashKey(group);
      if (typeof identity !== 'number' && typeof identity !== 'bigint') {
        return;
      }
      const count = (counts.get(identity) ?? 0) + 1;
      if (!Number.isSafeInteger(count)) {
        return;
      }
      counts.set(identity, count);
      if (counts.size > maxGroupedCountMapEntries) {
        return;
      }
    }
  }
  const keys = new BigInt64Array(counts.size);
  const totals = new Float64Array(counts.size);
  let position = 0;
  for (const [key, count] of counts) {
    keys[position] = BigInt(key);
    totals[position++] = count;
  }
  return { keys, counts: totals };
}

export function transfer(result?: GroupedCounts): ArrayBuffer[] {
  return result ? [result.keys.buffer, result.counts.buffer] : [];
}
