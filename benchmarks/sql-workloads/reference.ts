import assert from 'node:assert/strict';
import {
  isList,
  isNumber,
  isRecord,
  isString,
} from '../common/fixture-data.ts';
import type { QueryResult, SqlValue } from '../../src/index.ts';

export interface ReferenceResult {
  name: string;
  columns: { name: string; type: string }[];
  rows: (string | boolean | number | null)[][];
}

export function isReferenceResult(value: unknown):
  value is ReferenceResult {
  return (
    isRecord(value) &&
    isString(value.name) &&
    isList(value.columns) &&
    value.columns.every(
      (column) =>
        isRecord(column) && isString(column.name) && isString(column.type),
    ) &&
    isList(value.rows) &&
    value.rows.every(
      (row) =>
        isList(row) &&
        row.every(
          (cell) =>
            cell === null ||
            typeof cell === 'boolean' ||
            isNumber(cell) ||
            isString(cell),
        ),
    )
  );
}

type SqlEngine = Pick<
  typeof import('../../src/index.ts'),
  'SqlSession' | 'icebergSource' | 'formatDate' | 'formatDecimal' | 'decimal'
>;

export function isSqlEngine(value: unknown): value is SqlEngine {
  return (
    isRecord(value) &&
    typeof value.SqlSession === 'function' &&
    typeof value.icebergSource === 'function' &&
    typeof value.formatDate === 'function' &&
    typeof value.formatDecimal === 'function' &&
    typeof value.decimal === 'function'
  );
}

export function verifyWorkload(
  result: QueryResult,
  query: ReferenceResult,
  engine: SqlEngine,
): void {
  assert.deepEqual(
    result.columns.map(({ name }) => name),
    query.columns.map(({ name }) => name),
  );
  assert.equal(result.rows.length, query.rows.length, 'Row count');
  for (const [rowIndex, row] of result.rows.entries()) {
    assert.equal(
      row.length,
      query.columns.length,
      `Row ${rowIndex + 1} width`,
    );
    for (const [column, actual] of row.entries()) {
      const expected = query.rows[rowIndex]?.[column];
      const definition = query.columns[column];
      assert(definition && expected !== undefined, 'Missing workload cell');
      assert(
        matches(actual, expected, definition.type, engine),
        'Row ' +
          `${rowIndex + 1}` +
          ', ' +
          `${definition.name}` +
          ': expected ' +
          `${expected}` +
          ', got ' +
          `${String(actual)}`,
      );
    }
  }
}

function matches(
  actual: SqlValue,
  expected: ReferenceResult['rows'][number][number],
  kind: string,
  { decimal, formatDecimal, formatDate }: SqlEngine,
): boolean {
  if (actual === null || expected === null) {
    return actual === expected;
  }
  if (
    kind.startsWith('DECIMAL') ||
    kind.endsWith('INT') ||
    kind.endsWith('INTEGER')
  ) {
    let exact: string | undefined;
    if (
      typeof actual === 'bigint' ||
      (typeof actual === 'number' && Number.isSafeInteger(actual))
    ) {
      exact = String(actual);
    } else if (typeof actual === 'object' && actual.kind === 'decimal') {
      exact = formatDecimal(actual);
    }
    const normalize = (value: string) =>
      formatDecimal(decimal(value))
        .replace(/(\.\d*?)0+$/, '$1')
        .replace(/\.$/, '');
    return (
      exact !== undefined && normalize(exact) === normalize(String(expected))
    );
  }
  if (kind === 'DATE') {
    return (
      typeof actual === 'object' &&
      actual.kind === 'date' &&
      formatDate(actual) === expected
    );
  }
  if (typeof expected === 'number' && typeof actual === 'number') {
    return (
      Math.abs(actual - expected) <= 1e-12 * Math.max(1, Math.abs(expected))
    );
  }
  return actual === expected;
}
