import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  checkResultRows,
  effectiveResultRowsLimit,
  hasScanBudget,
  inheritScanBudget,
  recordScannedRows,
  setScanBudget,
} from '../../../src/runtime/query-limits.ts';
import {
  recursionLevel,
  resolveLimits,
  SqlLimitError,
  validateLimit,
  validateSqlLimits,
} from '../../../src/runtime/limits.ts';

test('shares scan budgets and combines session and request row limits', () => {
  const parent = new AbortController();
  const child = new AbortController();
  assert.equal(hasScanBudget(parent.signal), false);
  setScanBudget(parent.signal, 4);
  inheritScanBudget(child.signal, parent.signal);
  assert.equal(hasScanBudget(child.signal), true);
  recordScannedRows(child.signal, 2);
  recordScannedRows(parent.signal, 2);
  assert.throws(
    () => recordScannedRows(child.signal, 1),
    (error) =>
      error instanceof SqlLimitError &&
      error.limitName === 'maxScannedRows' &&
      error.actual === 5,
  );

  checkResultRows(undefined, 10);
  assert.throws(() => checkResultRows(2, 3), {
    limitName: 'maxResultRows',
    actual: 3,
  });
  assert.equal(effectiveResultRowsLimit(undefined, undefined), undefined);
  assert.equal(effectiveResultRowsLimit(undefined, 3), 3);
  assert.equal(effectiveResultRowsLimit(5, undefined), 5);
  assert.equal(effectiveResultRowsLimit(5, 3), 3);
  assert.equal(effectiveResultRowsLimit(2, 5), 2);
});

test('validates SQL limit options and resolves access-mode defaults', () => {
  for (const value of [null, 1, 'limits', []]) {
    assert.throws(() => validateSqlLimits(value), {
      sqlCode: 'INVALID_ARGUMENT',
    });
  }
  assert.throws(() => validateSqlLimits({ maxUnknownRows: 1 }), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => validateLimit('maxResultRows', null), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.equal(validateLimit('maxWorkingMemoryBytes', null), undefined);
  validateSqlLimits({ maxWorkingMemoryBytes: null });

  const full = resolveLimits(undefined);
  const restricted = resolveLimits(undefined, true);
  assert.equal(full.maxWorkingMemoryBytes, 256 * 1024 * 1024);
  assert.equal(restricted.maxWorkingMemoryBytes, 64 * 1024 * 1024);
  assert.equal(recursionLevel(full, undefined), 100);
  assert.equal(recursionLevel(full, 4), 4);
  assert.equal(recursionLevel(restricted, 120), 100);
});
