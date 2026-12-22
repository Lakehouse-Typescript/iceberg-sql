import type { Accumulator, AggregateSpec } from './aggregate-specification.ts';
import type { Group } from './aggregate-groups.ts';
import type { SqlRow } from '../../values/values.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';
import { requireValue } from '../../shared/require-value.ts';

export function stateAt(group: Group, index: number): Accumulator {
  return requireValue(
    group.accumulators[index],
    `Missing aggregate state at index ${index}`,
  );
}

export function groupOperations(
  specs: readonly AggregateSpec[], width: number,
) {
  const initial = (row: SqlRow): Group => ({
    row,
    accumulators: specs.map((spec) => spec.create()),
  });
  const empty = () => initial(Array.from({ length: width }, () => null));
  const result = (group: Group): SqlRow => [
    ...group.row,
    ...specs.map((spec, i) => spec.finish(stateAt(group, i))),
  ];
  const accumulate = (
    group: Group, row: SqlRow, memory?: MemoryReservation,
  ) => {
    for (const [index, spec] of specs.entries()) {
      spec.add(stateAt(group, index), row, memory);
    }
  };
  return { initial, empty, result, accumulate };
}
