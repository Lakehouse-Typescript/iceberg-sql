import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SqlRow, SqlValue } from '../../../src/values/values.ts';
import {
  reserveColumnGroup,
  reserveGroupedCountPart,
  reserveOrderedColumnPart,
} from '../../../src/query/select/select-aggregate-memory.ts';
import type {
  ColumnGroup,
  GroupedRowCounts,
  OrderedColumnGroups,
} from '../../../src/query/aggregate/column-aggregate.ts';
import {
  executionSignal,
  valueBytes,
  workingMemory,
} from '../../../src/runtime/working-memory.ts';
import { resolveLimits } from '../../../src/runtime/limits.ts';

function reservation(limit: number) {
  const signal = executionSignal(
    undefined,
    resolveLimits({ maxWorkingMemoryBytes: limit }),
  );
  assert(signal);
  const budget = workingMemory(signal);
  assert(budget);
  return { budget, memory: budget.reserve('Aggregate') };
}

function group(example: SqlRow): ColumnGroup {
  return {
    example,
    totals: [1n],
    small: new Float64Array([2]),
    counts: [1n],
    rows: 1n,
  };
}

test('accounts for packed and array-backed grouped count columns', () => {
  const packedValues = BigInt64Array.from([1n, 2n]);
  const indices = Uint32Array.from([1, 0]);
  const arrayValues: SqlValue[] = ['group', null];
  arrayValues.length = 3;
  const rowCounts = new Float64Array([2, 1]);
  const part: GroupedRowCounts = {
    columns: [
      { values: packedValues, indices },
      { values: arrayValues },
    ],
    rowCounts,
  };
  const expectedBytes = rowCounts.byteLength + packedValues.byteLength +
    indices.byteLength + valueBytes('group') + valueBytes(null);
  const { budget, memory } = reservation(expectedBytes);

  reserveGroupedCountPart(part, memory);
  assert.throws(() => memory.adjust(1), /working memory/);
  memory.release();
  budget.reserve('After release').adjust(expectedBytes);
  reserveGroupedCountPart(part, undefined);
});

test('accounts for ordered groups and rows passed by HAVING', () => {
  const first = group([1n]);
  const last = group([2n]);
  const { memory } = reservation(10_000);
  const part: OrderedColumnGroups = {
    first,
    last,
    passed: [[3n]],
  };

  reserveColumnGroup(first, memory);
  reserveOrderedColumnPart(part, memory);
  reserveOrderedColumnPart({ first, last: first, passed: [] }, memory);
  reserveOrderedColumnPart({ passed: [] }, undefined);
  memory.release();
});
