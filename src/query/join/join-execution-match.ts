import type {
  JoinExecutionPlan,
  JoinInputPlan,
  JoinMatch,
} from './join-execution.ts';
import { joinValue } from './join-keys.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';

export function isMutableSqlRow(row: SqlRow): row is SqlValue[] {
  return Array.isArray(row);
}

export function exactMatch(
  { kept, left, leftSlots, rightSlots }: JoinExecutionPlan,
  { buildRight, probe, combine }: JoinInputPlan,
): JoinMatch {
  if (!kept) {
    return (row, { row: buildRow }) => combine(row, buildRow);
  }
  const offset = buildRight ? 0 : left.columns.length;
  if (
    kept.length === probe.columns.length &&
    kept.every((slot, index) => slot === offset + index)
  ) {
    return (row) => row;
  }
  return (row, { row: buildRow }) => {
    const leftRow = buildRight ? row : buildRow;
    const rightRow = buildRight ? buildRow : row;
    const result = new Array<SqlValue>(kept.length);
    let index = 0;
    for (const slot of leftSlots) {
      result[index++] = joinValue(leftRow, slot);
    }
    for (const slot of rightSlots) {
      result[index++] = joinValue(rightRow, slot);
    }
    return result;
  };
}
