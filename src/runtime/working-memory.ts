import {
  WorkingMemory, type MemoryReservation as Reservation,
} from 'spark-typescript/execution';
import { SqlLimitError } from './limits.ts';
import type { ResolvedSqlLimits } from './limits.ts';
import { setJoinBudget, setScanBudget } from './query-limits.ts';
import type { SqlFile, SqlRow, SqlValue } from '../values/values.ts';
import { memoryEstimateBytes } from './memory-estimates.ts';
import {
  hexadecimalDigitsPerByte, hexadecimalRadix,
} from '../shared/numeric-constants.ts';
import { linkAbortSignal } from '../shared/linked-abort-signal.ts';
import { inheritCooperativeYields } from './cooperative.ts';

const budgets = new WeakMap<AbortSignal, WorkingMemory<SqlValue>>();
const explicitBudgets = new WeakSet<AbortSignal>();
const implicitExecutionSignals = new WeakSet<AbortSignal>();
const aggregateSpillLimits = new WeakMap<AbortSignal, number>();
const automaticAggregateSpills = new WeakSet<AbortSignal>();
const joinSpillLimits = new WeakMap<AbortSignal, number>();
const sortSpillLimits = new WeakMap<AbortSignal, number>();
const automaticJoinSpills = new WeakSet<AbortSignal>();
const subqueryScopes = new WeakMap<AbortSignal, MemoryReservation[]>();
const minimumSigned64 = -(1n << 63n);
const maximumSigned64 = (1n << 63n) - 1n;

export function workingMemory(signal?: AbortSignal) {
  return signal && budgets.get(signal);
}

export function isImplicitExecutionSignal(signal: AbortSignal): boolean {
  return implicitExecutionSignals.has(signal);
}

export function aggregateSpillLimit(signal?: AbortSignal): number | undefined {
  return signal && aggregateSpillLimits.get(signal);
}

export function automaticAggregateSpill(signal?: AbortSignal): boolean {
  return signal !== undefined && automaticAggregateSpills.has(signal);
}

export function joinSpillLimit(signal?: AbortSignal): number | undefined {
  return signal && joinSpillLimits.get(signal);
}

export function sortSpillLimit(signal?: AbortSignal): number | undefined {
  return signal && sortSpillLimits.get(signal);
}

export function automaticJoinSpill(signal?: AbortSignal): boolean {
  return signal !== undefined && automaticJoinSpills.has(signal);
}

export function hasExplicitWorkingMemoryLimit(signal?: AbortSignal): boolean {
  return signal !== undefined && explicitBudgets.has(signal);
}

export function executionSignal(
  signal: AbortSignal | undefined,
  {
    maxJoinComparisons,
    maxWorkingMemoryBytes,
    maxAggregateSpillBytes,
    maxJoinSpillBytes,
    maxSortSpillBytes,
    maxScannedRows,
    hasExplicitWorkingMemoryLimit,
    automaticAggregateSpill: automaticAggregate,
    automaticJoinSpill: automatic,
  }: ResolvedSqlLimits,
) {
  if (maxWorkingMemoryBytes === undefined &&
    maxAggregateSpillBytes === undefined &&
    maxJoinSpillBytes === undefined &&
    maxSortSpillBytes === undefined &&
    maxScannedRows === undefined && maxJoinComparisons === undefined) {
    if (signal) {return signal;}
    const scoped = linkAbortSignal();
    implicitExecutionSignals.add(scoped);
    return scoped;
  }
  const scoped = linkAbortSignal(signal);
  if (!signal || implicitExecutionSignals.has(signal)) {
    implicitExecutionSignals.add(scoped);
  }
  inheritCooperativeYields(scoped, signal);
  if (maxAggregateSpillBytes !== undefined) {
    aggregateSpillLimits.set(scoped, maxAggregateSpillBytes);
    if (automaticAggregate) {
      automaticAggregateSpills.add(scoped);
    }
  }
  if (maxJoinSpillBytes !== undefined) {
    joinSpillLimits.set(scoped, maxJoinSpillBytes);
    if (automatic) {
      automaticJoinSpills.add(scoped);
    }
  }
  if (maxSortSpillBytes !== undefined) {
    sortSpillLimits.set(scoped, maxSortSpillBytes);
  }
  if (maxWorkingMemoryBytes !== undefined) {
    budgets.set(scoped, new WorkingMemory(maxWorkingMemoryBytes, accounting));
    if (hasExplicitWorkingMemoryLimit) {
      explicitBudgets.add(scoped);
    }
  }
  if (maxScannedRows !== undefined) {
    setScanBudget(scoped, maxScannedRows);
  }
  if (maxJoinComparisons !== undefined) {
    setJoinBudget(scoped, maxJoinComparisons);
  }
  return scoped;
}

export function inheritWorkingMemory(
  signal: AbortSignal,
  parent?: AbortSignal,
) {
  if (parent && implicitExecutionSignals.has(parent)) {
    implicitExecutionSignals.add(signal);
  }
  inheritCooperativeYields(signal, parent);
  const spillLimit = aggregateSpillLimit(parent);
  if (spillLimit !== undefined) {
    aggregateSpillLimits.set(signal, spillLimit);
    if (automaticAggregateSpill(parent)) {
      automaticAggregateSpills.add(signal);
    }
  }
  const joinLimit = joinSpillLimit(parent);
  if (joinLimit !== undefined) {
    joinSpillLimits.set(signal, joinLimit);
    if (automaticJoinSpill(parent)) {
      automaticJoinSpills.add(signal);
    }
  }
  const sortLimit = sortSpillLimit(parent);
  if (sortLimit !== undefined) {
    sortSpillLimits.set(signal, sortLimit);
  }
  const budget = workingMemory(parent);
  if (budget) {
    budgets.set(signal, budget);
  }
  if (hasExplicitWorkingMemoryLimit(parent)) {
    explicitBudgets.add(signal);
  }
  return budget;
}

export function subqueryMemory(
  signal: AbortSignal | undefined,
  operator: string,
) {
  if (!signal) {
    return;
  }
  const memory = workingMemory(signal)?.reserve(operator);
  if (memory) {
    subqueryScopes.get(signal)?.push(memory);
  }
  return memory;
}

export function scopeSubqueryMemory(signal: AbortSignal): () => void {
  const reservations: MemoryReservation[] = [];
  subqueryScopes.set(signal, reservations);
  return () => {
    subqueryScopes.delete(signal);
    for (const memory of reservations) {
      memory.release();
    }
  };
}

export type MemoryReservation = Reservation<SqlValue>;

const accounting = {
  rowBytes,
  valueBytes,
  exceeded(limit: number, actual: number, operator: string) {
    return new SqlLimitError(
      'maxWorkingMemoryBytes', limit, actual,
      `${operator} needs ${actual} bytes of estimated working memory ` +
        `with a limit of ${limit} bytes`,
      operator,
    );
  },
};

export function addMemoryTrackedSetValue<Value extends SqlValue>(
  values: Set<Value>,
  value: Value,
  memory?: MemoryReservation,
  overhead = memoryEstimateBytes.hashEntryKey,
): boolean {
  if (values.has(value)) {
    return false;
  }
  memory?.value(value, overhead);
  values.add(value);
  return true;
}

const containerBytes = memoryEstimateBytes.container;
const slotBytes = memoryEstimateBytes.valueSlot;

function bigintBytes(value: bigint): number {
  if (value >= minimumSigned64 && value <= maximumSigned64) {
    return memoryEstimateBytes.bigintBase + 8;
  }
  return memoryEstimateBytes.bigintBase +
    Math.ceil(
      value.toString(hexadecimalRadix).length / hexadecimalDigitsPerByte,
    );
}

function fileBytes(value: SqlFile): number {
  return containerBytes +
    (value.uri?.length ?? 0) * memoryEstimateBytes.utf16CodeUnit +
    (value.content_type?.length ?? 0) * memoryEstimateBytes.utf16CodeUnit +
    (value.checksum?.length ?? 0) * memoryEstimateBytes.utf16CodeUnit +
    (value.inline?.bytes.byteLength ?? 0) +
    (value.offset === null ? 0 : bigintBytes(value.offset)) +
    (value.size === null ? 0 : bigintBytes(value.size));
}

export function valueBytes(value: SqlValue): number {
  if (value === null) {
    return 0;
  }
  switch (typeof value) {
    case 'string':
      return memoryEstimateBytes.stringBase +
        value.length * memoryEstimateBytes.utf16CodeUnit;
    case 'bigint':
      return bigintBytes(value);
    case 'number':
      return memoryEstimateBytes.number;
    case 'boolean':
      return 0;
  }
  switch (value.kind) {
    case 'binary':
    case 'geometry':
    case 'geography':
      return containerBytes + value.bytes.byteLength;
    case 'variant':
      return containerBytes +
        value.metadata.byteLength + value.value.byteLength;
    case 'file':
      return fileBytes(value);
    case 'decimal':
      return containerBytes + bigintBytes(value.coefficient);
    case 'timestamp':
      return containerBytes + bigintBytes(value.epochNanoseconds);
    case 'interval':
      return containerBytes + ('months' in value
        ? bigintBytes(value.months) + bigintBytes(value.days) +
          bigintBytes(value.microseconds)
        : bigintBytes(value.value));
    case 'time':
      return containerBytes + bigintBytes(value.microseconds);
    case 'list':
      return containerBytes + rowBytes(value.elements);
    case 'struct': {
      let bytes = containerBytes;
      for (const [name, field] of Object.entries(value.fields)) {
        bytes += slotBytes + valueBytes(name) + valueBytes(field);
      }
      return bytes;
    }
    case 'map': {
      let bytes = containerBytes;
      for (const entry of value.entries) {
        bytes += slotBytes + rowBytes(entry);
      }
      return bytes;
    }
    case 'date':
      return containerBytes;
  }
}

export function rowBytes(row: SqlRow): number {
  let bytes = containerBytes + row.length * slotBytes;
  for (const value of row) {
    bytes += valueBytes(value);
  }
  return bytes;
}
