import { rankColumnBatches } from 'spark-typescript/execution';
import { SqlError } from '../../shared/errors.ts';
import { findColumnAccess } from '../../expression/expression.ts';
import type {
  SqlColumnBatch, ColumnVector,
} from '../../table-source/source.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';
import { rankingHeap } from '../../runtime/ordering.ts';
import { workingMemory } from '../../runtime/working-memory.ts';
import { requireValue } from '../../shared/require-value.ts';
import type { PreparedSelect } from './select-planner.ts';

export function prepareColumnTopN(selection: PreparedSelect) {
  const { source, projections, orderItems, order, capacity } = selection;
  const access = (expression: (typeof orderItems)[number]['by']) => {
    if (expression.type !== 'ref') {
      return;
    }
    const bound = findColumnAccess(source.columns, expression);
    if (!bound || bound.path.length) {
      return;
    }
    const { index, column } = bound;
    return {
      index,
      coefficient:
        source.exposesDecimalCoefficients && column.type === 'decimal',
    };
  };
  const projectionSlots = projections.map(({ slot }) => slot);
  const keys = orderItems.map(({ by }) => access(by));
  if (!projectionSlots.every((slot): slot is number => slot !== undefined) ||
    keys.some((item) => !item)) {
    return;
  }
  const keySlots = keys.map((item) => requireValue(item, 'Missing top-N key'));
  const rank = async (
    batches: AsyncIterable<SqlColumnBatch, unknown, unknown>,
    signal?: AbortSignal,
  ): Promise<SqlRow[]> => {
    const memory = workingMemory(signal)?.reserve('TopN');
    const ranked = rankingHeap(order, capacity, memory);
    try {
      return await rankColumnBatches<SqlValue>(
        batches, ranked, projectionSlots,
        (vectors) => keySlots.map(({ index, coefficient }) =>
          keyReader(
            requireValue(vectors[index], 'Missing top-N key vector'),
            coefficient ?? false,
          ),
        ),
        signal,
        () => new SqlError('INTERNAL_ERROR', 'Missing top-N projection vector'),
      );
    } finally {
      memory?.release();
    }
  };
  const partitionTopN = {
    capacity,
    keys: keySlots.map(({ index }, i) => {
      const { direction, nullsFirst } =
        requireValue(order[i], 'Missing top-N order');
      return { slot: index, direction, nullsFirst };
    }),
  };
  return { rank, partitionTopN };
}

function keyReader(vector: ColumnVector, coefficient: boolean) {
  if (!coefficient) {
    return (row: number): SqlValue => vector.get(row);
  }
  const read = requireValue(
    vector.decimalCoefficient, 'Missing top-N decimal coefficient reader',
  );
  return (row: number): SqlValue => read.call(vector, row);
}
