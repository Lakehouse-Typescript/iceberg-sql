import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import { valueBytes } from '../../runtime/working-memory.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';
import type {
  ColumnGroup,
  GroupedRowCounts,
  OrderedColumnGroups,
} from '../aggregate/column-aggregate.ts';

export function reserveColumnGroup(
  group: ColumnGroup,
  memory: MemoryReservation | undefined,
): void {
  memory?.row(
    group.example,
    memoryEstimateBytes.aggregateGroupRow + memoryEstimateBytes.aggregateState +
      group.totals.length * 8 + group.small.byteLength +
      group.counts.length * 16,
  );
}

export function reserveGroupedCountPart(
  part: GroupedRowCounts,
  memory: MemoryReservation | undefined,
): void {
  memory?.adjust(part.rowCounts.byteLength);
  for (const column of part.columns) {
    const { values, indices } = column;
    if (ArrayBuffer.isView(values)) {
      memory?.adjust(values.byteLength);
    } else {
      for (let index = 0; index < values.length; index++) {
        const value = values[index];
        if (value !== undefined) {
          memory?.adjust(valueBytes(value));
        }
      }
    }
    if (indices) {
      memory?.adjust(indices.byteLength);
    }
  }
}

export function reserveOrderedColumnPart(
  part: OrderedColumnGroups,
  memory: MemoryReservation | undefined,
): void {
  if (part.first) {
    reserveColumnGroup(part.first, memory);
  }
  if (part.last && part.last !== part.first) {
    reserveColumnGroup(part.last, memory);
  }
  for (const row of part.passed) {
    memory?.row(row, memoryEstimateBytes.valueSlot);
  }
}
