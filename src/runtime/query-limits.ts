import { SqlLimitError, validateLimit } from './limits.ts';
import { requireValue } from '../shared/require-value.ts';

interface ScanBudget {
  readonly limit: number;
  rows: number;
}

interface JoinBudget {
  readonly limit: number;
  comparisons: number;
}

const scanBudgets = new WeakMap<AbortSignal, ScanBudget>();
const joinBudgets = new WeakMap<AbortSignal, JoinBudget>();

export function hasJoinBudget(signal?: AbortSignal): boolean {
  return Boolean(signal && joinBudgets.has(signal));
}

export function setJoinBudget(signal: AbortSignal, limit: number): void {
  joinBudgets.set(signal, { limit, comparisons: 0 });
}

export function inheritJoinBudget(
  signal: AbortSignal,
  parent?: AbortSignal,
): void {
  const budget = parent && joinBudgets.get(parent);
  if (budget) {
    joinBudgets.set(signal, budget);
  }
}

export function recordJoinComparison(signal?: AbortSignal): void {
  const budget = signal && joinBudgets.get(signal);
  if (!budget) {
    return;
  }
  const actual = budget.comparisons + 1;
  if (actual > budget.limit) {
    throw new SqlLimitError(
      'maxJoinComparisons', budget.limit, actual,
      `Joins or expansions exceeded their comparison limit of ${budget.limit}`,
      'Join',
    );
  }
  budget.comparisons = actual;
}

export function setScanBudget(signal: AbortSignal, limit: number): void {
  scanBudgets.set(signal, { limit, rows: 0 });
}

export function hasScanBudget(signal: AbortSignal): boolean {
  return scanBudgets.has(signal);
}

export function inheritScanBudget(
  signal: AbortSignal,
  parent?: AbortSignal,
): void {
  const budget = parent && scanBudgets.get(parent);
  if (budget) {
    scanBudgets.set(signal, budget);
  }
}

export function recordScannedRows(
  signal: AbortSignal | undefined,
  rowCount: number,
): void {
  const budget = requireValue(
    signal && scanBudgets.get(signal),
    'Missing statement scan budget',
  );
  const actual = budget.rows + rowCount;
  if (actual > budget.limit) {
    throw new SqlLimitError(
      'maxScannedRows', budget.limit, actual,
      `Table scans exceeded their row limit of ${budget.limit}`, 'Scan',
    );
  }
  budget.rows = actual;
}

export function checkResultRows(limit: number | undefined, actual: number) {
  if (limit !== undefined && actual > limit) {
    throw new SqlLimitError(
      'maxResultRows', limit, actual,
      `Query result exceeded its row limit of ${limit}`,
    );
  }
}

export function checkCollectedRows(
  limit: number | undefined,
  actual: number,
): void {
  if (limit !== undefined && actual > limit) {
    throw new SqlLimitError(
      'maxCollectedRows', limit, actual,
      `Collecting the result exceeded the row limit of ${limit}`, 'Result',
    );
  }
}

export function effectiveResultRowsLimit(
  sessionLimit: number | undefined,
  requestLimit: number | undefined,
): number | undefined {
  const requested = validateLimit('maxResultRows', requestLimit);
  if (requested === undefined) {
    return sessionLimit;
  }
  return sessionLimit === undefined
    ? requested
    : Math.min(sessionLimit, requested);
}
