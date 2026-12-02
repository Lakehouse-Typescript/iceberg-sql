import { requireValue } from '../../shared/require-value.ts';
import type { Coefficient } from './column-aggregate-coefficient.ts';
import { exactArithmetic } from './column-aggregate-coefficient.ts';
import type { ColumnVector } from '../../table-source/source.ts';
import { decimal, decimalAtScale } from '../../values/values.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';
import type { DecimalType } from '../../values/decimal-type.ts';
import type { ColumnGroup } from './column-groups.ts';

export interface ColumnAggregateTotal extends Coefficient {
  count: boolean;
  sumType?: DecimalType;
  sumLimit?: bigint;
  sumNumberLimit?: number;
  fastNumberSum?: boolean;
}

export interface PreparedColumnTotals {
  readonly totals: ColumnAggregateTotal[];
  readonly output: ((group: ColumnGroup) => SqlValue)[];
  readonly countRows: boolean;
}

const addExact = exactArithmetic('+');

export function smallAmount(group: ColumnGroup, index: number): number {
  return requireValue(group.small[index], 'Missing small decimal total');
}

export function groupCount(group: ColumnGroup, index: number): bigint {
  return requireValue(group.counts[index], 'Missing column aggregate count');
}

export function incrementRows(group: ColumnGroup): void {
  const rows = group.rows;
  group.rows = typeof rows === 'number' && rows < Number.MAX_SAFE_INTEGER
    ? rows + 1
    : BigInt(rows) + 1n;
}

function addAmount(
  group: ColumnGroup,
  index: number,
  value: number | bigint,
  total: ColumnAggregateTotal,
): void {
  if (
    total.fastNumberSum &&
    typeof value === 'number' &&
    group.totals[index] === 0n
  ) {
    const next = smallAmount(group, index) + value;
    if (Number.isSafeInteger(next)) {
      group.small[index] = next;
      return;
    }
  }
  if (total.sumType) {
    const previous = smallAmount(group, index);
    const bigPart = group.totals[index] ?? 0n;
    if (typeof value === 'bigint' || bigPart !== 0n) {
      const coefficient = bigPart + BigInt(previous) + BigInt(value);
      const limit = requireValue(total.sumLimit, 'Missing decimal sum limit');
      if (coefficient >= limit || coefficient <= -limit) {
        decimalAtScale(
          decimal(coefficient, total.scale),
          total.sumType.precision,
          total.sumType.scale,
        );
      }
    } else if (typeof value === 'number') {
      const next = previous + value;
      if (!Number.isSafeInteger(next)) {
        const coefficient = BigInt(previous) + BigInt(value);
        const limit = requireValue(total.sumLimit, 'Missing decimal sum limit');
        if (coefficient >= limit || coefficient <= -limit) {
          decimalAtScale(
            decimal(coefficient, total.scale),
            total.sumType.precision,
            total.sumType.scale,
          );
        }
      } else {
        const numberLimit = requireValue(
          total.sumNumberLimit,
          'Missing decimal sum limit',
        );
        if (
          numberLimit <= Number.MAX_SAFE_INTEGER &&
          (next >= numberLimit || next <= -numberLimit)
        ) {
          decimalAtScale(
            decimal(BigInt(next), total.scale),
            total.sumType.precision,
            total.sumType.scale,
          );
        }
      }
    }
  }
  if (typeof value === 'bigint') {
    group.totals[index] = (group.totals[index] ?? 0n) + value;
    return;
  }
  const previous = smallAmount(group, index);
  const next = previous + value;
  if (Number.isSafeInteger(next)) {
    group.small[index] = next;
    group.totals[index] ??= 0n;
  } else {
    group.totals[index] = (group.totals[index] ?? 0n) + BigInt(previous);
    group.small[index] = value;
  }
}

type BoundTotal = (row: number) => number | bigint | null;
type BoundRowAdder = (group: ColumnGroup, row: number) => void;
type BoundBatchAdder = (group: ColumnGroup, rowCount: number) => void;
interface TotalBinding {
  vectors?: readonly ColumnVector[];
  values: BoundTotal[];
}

function bindTotals(
  totals: readonly ColumnAggregateTotal[],
  vectors: readonly ColumnVector[],
): BoundTotal[] {
  return totals.map((total) =>
    total.bind?.(vectors) ?? ((index: number) => total.read(vectors, index)),
  );
}

function addBoundValue(
  group: ColumnGroup,
  index: number,
  value: number | bigint,
  total: ColumnAggregateTotal,
): void {
  if (
    total.fastNumberSum &&
    typeof value === 'number' &&
    group.totals[index] === 0n
  ) {
    const next = smallAmount(group, index) + value;
    if (Number.isSafeInteger(next)) {
      group.small[index] = next;
      if (total.count) {
        group.counts[index] = groupCount(group, index) + 1n;
      }
      return;
    }
  }
  addAmount(group, index, value, total);
  if (total.count) {
    group.counts[index] = groupCount(group, index) + 1n;
  }
}

function bindRowAdder(
  totals: readonly ColumnAggregateTotal[],
  width: number,
  countPerRow: boolean,
): ((vectors: readonly ColumnVector[]) => BoundRowAdder) | undefined {
  if (!width) {
    return;
  }
  return (vectors) => {
    const bound = bindTotals(totals, vectors);
    return (group, row) => {
      if (countPerRow) {
        incrementRows(group);
      }
      for (let index = 0; index < width; index++) {
        const read = requireValue(bound[index], 'Missing bound column total');
        const value = read(row);
        if (value !== null) {
          addBoundValue(
            group,
            index,
            value,
            requireValue(totals[index], 'Missing column total'),
          );
        }
      }
    };
  };
}

function addUngroupedRows(
  group: ColumnGroup,
  rowCount: number,
  totals: readonly ColumnAggregateTotal[],
  bound: readonly BoundTotal[],
): void {
  const width = totals.length;
  const small = new Float64Array(width);
  const big = new Array<bigint | null>(width).fill(null);
  const hasValue = new Uint8Array(width);
  const counts = new Float64Array(width);
  for (let row = 0; row < rowCount; row++) {
    for (let index = 0; index < width; index++) {
      const read = requireValue(bound[index], 'Missing bound column total');
      const value = read(row);
      if (value === null) {
        continue;
      }
      hasValue[index] = 1;
      if (typeof value === 'bigint') {
        const previous = requireValue(small[index], 'Missing small total');
        big[index] = (big[index] ?? 0n) + BigInt(previous) + value;
        small[index] = 0;
      } else {
        const previous = requireValue(small[index], 'Missing small total');
        const next = previous + value;
        const bigValue = requireValue(big[index], 'Missing exact total');
        if (bigValue !== null) {
          big[index] = bigValue + BigInt(value);
        } else if (Number.isSafeInteger(next)) {
          small[index] = next;
        } else {
          big[index] = BigInt(previous) + BigInt(value);
          small[index] = 0;
        }
      }
      if (requireValue(totals[index], 'Missing column total').count) {
        const count = requireValue(counts[index], 'Missing total count');
        counts[index] = count + 1;
      }
    }
  }
  for (let index = 0; index < width; index++) {
    const total = requireValue(totals[index], 'Missing column total');
    if (hasValue[index]) {
      const amount = big[index] ??
        requireValue(small[index], 'Missing small total');
      addAmount(group, index, amount, total);
    }
    if (total.count && counts[index]) {
      const count = requireValue(counts[index], 'Missing total count');
      group.counts[index] = groupCount(group, index) + BigInt(count);
    }
  }
}

function bindUngroupedBatchAdder(
  totals: readonly ColumnAggregateTotal[],
  grouped: boolean,
): ((vectors: readonly ColumnVector[]) => BoundBatchAdder) | undefined {
  if (grouped || !totals.length) {
    return;
  }
  return (vectors) => {
    const bound = bindTotals(totals, vectors);
    return (group, rowCount) =>
      addUngroupedRows(group, rowCount, totals, bound);
  };
}

function addTotals(
  group: ColumnGroup,
  vectors: readonly ColumnVector[],
  row: number,
  totals: readonly ColumnAggregateTotal[],
  countPerRow: boolean,
  binding: TotalBinding,
): void {
  if (vectors !== binding.vectors) {
    binding.values = bindTotals(totals, vectors);
    binding.vectors = vectors;
  }
  if (countPerRow) {
    incrementRows(group);
  }
  for (let index = 0; index < totals.length; index++) {
    const total = requireValue(totals[index], 'Missing column total');
    const value = requireValue(
      binding.values[index], 'Missing bound column total',
    )(row);
    if (value === null) {
      continue;
    }
    addAmount(group, index, value, total);
    if (total.count) {
      group.counts[index] = groupCount(group, index) + 1n;
    }
  }
}

function mergeGroupAdder(
  totals: readonly ColumnAggregateTotal[],
): (target: ColumnGroup, group: ColumnGroup) => void {
  return (target, group) => {
    target.rows = addExact(target.rows, group.rows);
    for (const [index, amount] of group.totals.entries()) {
      if (amount !== null) {
        const total = requireValue(totals[index], 'Missing column total');
        const coefficient = BigInt(target.totals[index] ?? 0n) +
          BigInt(smallAmount(target, index)) + amount +
          BigInt(smallAmount(group, index));
        if (total.sumType) {
          decimalAtScale(
            decimal(coefficient, total.scale),
            total.sumType.precision,
            total.sumType.scale,
          );
        }
        target.totals[index] = coefficient;
        target.small[index] = 0;
      }
      target.counts[index] = groupCount(target, index) +
        groupCount(group, index);
    }
  };
}

function* finishGroups(
  groups: Iterable<ColumnGroup, unknown, unknown>,
  finishGroup: (group: ColumnGroup) => SqlRow,
): Generator<SqlRow, void, unknown> {
  for (const group of groups) {
    yield finishGroup(group);
  }
}

export function groupOperations(
  { totals, output, countRows }: PreparedColumnTotals,
  grouped: boolean,
) {
  const width = totals.length;
  const emptyTotals: (bigint | null)[] = [];
  const emptyCounts: bigint[] = [];
  const emptySmall = new Float64Array(0);
  const create = (example: SqlRow): ColumnGroup => ({
    example,
    totals: width ? new Array<bigint | null>(width).fill(null) : emptyTotals,
    small: width ? new Float64Array(width) : emptySmall,
    counts: width ? new Array<bigint>(width).fill(0n) : emptyCounts,
    rows: 0,
  });
  const finishGroup = (group: ColumnGroup): SqlRow => [
    ...group.example,
    ...output.map((read) => read(group)),
  ];
  const countPerRow = grouped && countRows;
  const binding: TotalBinding = { values: [] };
  const add = width
    ? (group: ColumnGroup, vectors: readonly ColumnVector[], row: number) =>
        addTotals(group, vectors, row, totals, countPerRow, binding)
    : incrementRows;
  const addBatchRows = !grouped && countRows
    ? (group: ColumnGroup, rows: number) => {
        group.rows = addExact(group.rows, rows);
      }
    : undefined;
  const bindBatch = bindRowAdder(totals, width, countPerRow);
  const bindUngroupedBatch = bindUngroupedBatchAdder(totals, grouped);
  const mergeGroup = mergeGroupAdder(totals);
  const finish = (groups: Iterable<ColumnGroup, unknown, unknown>) =>
    finishGroups(groups, finishGroup);
  return {
    create,
    add,
    bindBatch,
    bindUngroupedBatch,
    addBatchRows,
    mergeGroup,
    finish,
    finishGroup,
  };
}
