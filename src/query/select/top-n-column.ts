import { findColumnAccess } from '../../expression/expression.ts';
import type {
  SqlColumnBatch, ColumnVector,
} from '../../table-source/source.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';
import { rankingHeap } from '../../runtime/ordering.ts';
import { workingMemory } from '../../runtime/working-memory.ts';
import {
  cooperativeYield, cooperativeYieldInterval, cooperativeYieldsEnabled,
} from '../../runtime/cooperative.ts';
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
  return async (
    batches: AsyncIterable<SqlColumnBatch, unknown, unknown>,
    signal?: AbortSignal,
  ): Promise<SqlRow[]> => {
    const memory = workingMemory(signal)?.reserve('TopN');
    const ranked = rankingHeap(order, capacity, memory);
    const values = new Array<SqlValue>(keySlots.length);
    let position = 0;
    try {
      signal?.throwIfAborted();
      for await (const { rowCount, vectors } of batches) {
        signal?.throwIfAborted();
        const projections = projectionSlots.map((slot) =>
          requireValue(vectors[slot], 'Missing top-N projection vector'),
        );
        const readers = keySlots.map(({ index, coefficient }) =>
          keyReader(
            requireValue(vectors[index], 'Missing top-N key vector'),
            coefficient ?? false,
          ),
        );
        for (let row = 0; row < rowCount; row++, position++) {
          if (position % cooperativeYieldInterval === 0) {
            signal?.throwIfAborted();
          }
          if (position % cooperativeYieldInterval === 0 &&
            cooperativeYieldsEnabled(signal)) {
            await cooperativeYield(signal);
          }
          for (let key = 0; key < readers.length; key++) {
            const read = requireValue(readers[key], 'Missing top-N reader');
            values[key] = read(row);
          }
          ranked.addLazy(values, position, () =>
            projections.map((vector) => vector.get(row)),
          );
        }
      }
      signal?.throwIfAborted();
      return (await ranked.sorted(signal)).map(({ row }) => row);
    } finally {
      memory?.release();
    }
  };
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
