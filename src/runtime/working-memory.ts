import { SqlLimitError } from './limits.ts';
import type { ResolvedSqlLimits } from './limits.ts';
import { setScanBudget } from './query-limits.ts';
import type { SqlRow, SqlValue } from '../values/values.ts';

const budgets = new WeakMap<AbortSignal, WorkingMemory>();
const subqueryScopes = new WeakMap<AbortSignal, MemoryReservation[]>();

export function workingMemory(signal?: AbortSignal) {
  return signal && budgets.get(signal);
}

export function executionSignal(
  signal: AbortSignal | undefined,
  { maxWorkingMemoryBytes, maxScannedRows }: ResolvedSqlLimits,
) {
  if (maxWorkingMemoryBytes === undefined && maxScannedRows === undefined) {
    return signal;
  }
  const own = new AbortController().signal;
  const scoped = signal ? AbortSignal.any([signal, own]) : own;
  if (maxWorkingMemoryBytes !== undefined) {
    budgets.set(scoped, new WorkingMemory(maxWorkingMemoryBytes));
  }
  if (maxScannedRows !== undefined) {
    setScanBudget(scoped, maxScannedRows);
  }
  return scoped;
}

export function inheritWorkingMemory(
  signal: AbortSignal,
  parent?: AbortSignal,
) {
  const budget = workingMemory(parent);
  if (budget) {
    budgets.set(signal, budget);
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

class WorkingMemory {
  readonly #limit: number;
  #bytes = 0;
  #peakBytes = 0;

  constructor(limit: number) {
    this.#limit = limit;
  }

  get peakBytes(): number {
    return this.#peakBytes;
  }

  adjust(bytes: number, operator: string): void {
    const actual = this.#bytes + bytes;
    if (actual > this.#limit) {
      throw new SqlLimitError(
        'maxWorkingMemoryBytes', this.#limit, actual,
        `${operator} needs ${actual} bytes of estimated working memory ` +
          `with a limit of ${this.#limit} bytes`,
        operator,
      );
    }
    this.#bytes = actual;
    this.#peakBytes = Math.max(this.#peakBytes, actual);
  }

  reserve(operator: string): MemoryReservation {
    return new MemoryReservation(this, operator);
  }
}

export class MemoryReservation {
  readonly #budget: WorkingMemory;
  readonly #operator: string;
  #bytes = 0;

  constructor(budget: WorkingMemory, operator: string) {
    this.#budget = budget;
    this.#operator = operator;
  }

  adjust(bytes: number): void {
    this.#budget.adjust(bytes, this.#operator);
    this.#bytes += bytes;
  }

  row(row: SqlRow, overhead: number): void {
    this.adjust(rowBytes(row) + overhead);
  }

  value(value: SqlValue, overhead: number): void {
    this.adjust(valueBytes(value) + overhead);
  }

  release(): void {
    this.adjust(-this.#bytes);
  }
}

const containerBytes = 32;
const slotBytes = 8;

function bigintBytes(value: bigint): number {
  return 16 + Math.ceil(value.toString(16).length / 2);
}

export function valueBytes(value: SqlValue): number {
  if (value === null) {
    return 0;
  }
  switch (typeof value) {
    case 'string':
      return 24 + value.length * 2;
    case 'bigint':
      return bigintBytes(value);
    case 'number':
      return 8;
    case 'boolean':
      return 0;
  }
  switch (value.kind) {
    case 'binary':
      return containerBytes + value.bytes.byteLength;
    case 'variant':
      return containerBytes +
        value.metadata.byteLength + value.value.byteLength;
    case 'decimal':
      return containerBytes + bigintBytes(value.coefficient);
    case 'timestamp':
      return containerBytes + bigintBytes(value.epochNanoseconds);
    case 'interval':
      return containerBytes + bigintBytes(value.value);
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
