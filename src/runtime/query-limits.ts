import { SqlLimitError, validateLimit } from './limits.ts';
import { requireValue } from '../shared/require-value.ts';

interface ScanBudget {
  readonly limit: number;
  rows: number;
}

const scanBudgets = new WeakMap<AbortSignal, ScanBudget>();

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
