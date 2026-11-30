import type { Expr } from '../../parser/ast.ts';
import { columnIndex } from '../../expression/expression.ts';
import { batchesFor } from '../../query-plan/plan.ts';
import type { CountedRow, Relation, RowBatch } from '../../query-plan/plan.ts';
import { hashKey } from '../../values/values.ts';
import type { HashKey, SqlRow } from '../../values/values.ts';
import { groupedCountWorker } from './grouped-count.ts';
import type { GroupedCountInput, GroupedCounts } from './grouped-count.ts';
import { translatePredicate } from '../../table-source/scan-predicate.ts';
import { usesOnly } from './join-predicates.ts';
import { joinColumn, joinValue } from './join-keys.ts';
import { requireValue } from '../../shared/require-value.ts';

export function countLeftJoin(
  left: Relation,
  right: Relation,
  [leftKey, rightKey]: [number, number],
  conditions: readonly Expr[],
  parameters: SqlRow,
  maxStringLength?: number,
): Relation['leftJoinCounts'] {
  const worker = groupedCountWorker;
  const run = right.runColumnPartitions?.bind(right);
  if (!worker || right.plan.operator !== 'Scan' || !run) {
    return;
  }
  const keyType = joinColumn(left.columns, leftKey).type;
  if (
    (keyType !== 'integer' && keyType !== 'bigint') ||
    keyType !== joinColumn(right.columns, rightKey).type
  ) {
    return;
  }
  if (
    !conditions.every(
      (expr) =>
        usesOnly(expr, right.columns) &&
        !usesOnly(expr, left.columns) &&
        (translatePredicate(expr, right.columns, parameters)?.exact ||
          (expr.type === 'binary' &&
            (expr.op === 'LIKE' || expr.op === 'NOT LIKE') &&
            expr.right.type === 'string' &&
            expr.left.type === 'ref' &&
            joinColumn(right.columns, columnIndex(right.columns, expr.left))
              .type === 'string')),
    )
  ) {
    return;
  }
  return {
    leftWidth: left.columns.length,
    async count(column, signal) {
      const input: GroupedCountInput = {
        columns: right.columns,
        key: rightKey,
        value: column - left.columns.length,
        conditions,
        parameters,
        maxStringLength,
      };
      const parts = await run<GroupedCounts | undefined>(
        worker,
        input,
        signal,
      );
      if (
        !parts?.every((part): part is GroupedCounts => part !== undefined)
      ) {
        return;
      }
      const counts = new Map<HashKey, number | bigint>();
      for (const { keys, counts: rows } of parts) {
        signal?.throwIfAborted();
        for (const [index, value] of keys.entries()) {
          const key = hashKey(value);
          const previous = counts.get(key) ?? 0;
          const amount = requireValue(
            rows[index],
            'Missing joined row count',
          );
          if (typeof previous === 'bigint') {
            counts.set(key, previous + BigInt(amount));
          } else {
            const total = previous + amount;
            counts.set(
              key,
              Number.isSafeInteger(total)
                ? total
                : BigInt(previous) + BigInt(amount),
            );
          }
        }
      }
      async function* matchCounts(
        rows: RowBatch,
      ): AsyncGenerator<CountedRow, void, unknown> {
        for await (const row of rows) {
          const key = joinValue(row, leftKey);
          yield {
            row,
            count: key === null ? 0n : BigInt(counts.get(hashKey(key)) ?? 0),
          };
        }
      }
      return (async function* () {
        const batches = batchesFor(left, signal);
        if (batches) {
          for await (const batch of batches) {
            yield matchCounts(batch);
          }
        } else {
          for await (const row of left.rows(signal)) {
            yield matchCounts([row]);
          }
        }
      })();
    },
  };
}
