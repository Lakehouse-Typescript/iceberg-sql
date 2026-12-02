import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compareDuckDbFloat,
} from '../../../benchmarks/common/duckdb-reference.ts';
import {
  checkTpcdsScale,
  tpcdsQueryIds,
  tpcdsReferenceRows,
  tpcdsReleaseQueries,
  tpcdsSf1Tables,
} from '../../../benchmarks/tpcds/workloads.ts';
import { decimal } from '../../../src/index.ts';

test('DuckDB float checks account for Spark decimal rounding', () => {
  compareDuckDbFloat(-0, 0, 'Signed zero');
  compareDuckDbFloat(1_234_567_890_123n, 1_234_567_890_123, 'Bigint');
  compareDuckDbFloat(decimal('25.522006'), 25.522005853257337, 'TPC-H Q01');
  compareDuckDbFloat(
    decimal('-0.434627245'), -0.4346272450600226, 'TPC-DS Q36',
  );
  compareDuckDbFloat(decimal('1.234567'), 1.2345665, 'Half-unit boundary');
  assert.throws(
    () => compareDuckDbFloat(decimal('1.234567'), 1.2345664, 'Outside scale'),
    /1\.234567 differs from 1\.2345664/,
  );
  assert.throws(() => compareDuckDbFloat(1.234567, 1.2345665, 'Two floats'));
});

test('TPC-DS Q58 shares account for the rounded intermediate average', () => {
  const columns = ['ss_dev', 'ss_item_rev', 'average'];
  const rows = [['103.0533631736319', '3608.52', '3501.603333333333']];
  const adjusted = tpcdsReferenceRows('q58', columns, rows)[0];
  assert(adjusted);
  compareDuckDbFloat(decimal('103.0533631834420'), Number(adjusted[0]), 'Q58');
  assert.deepEqual(adjusted.slice(1), rows[0]?.slice(1));
  assert.equal(tpcdsReferenceRows('q57', columns, rows), rows);
});

test('validates TPC-DS query selections and reference scale tables', () => {
  assert.equal(tpcdsQueryIds([]), tpcdsReleaseQueries);
  assert.deepEqual(tpcdsQueryIds(['1', '58', '99']), [1, 58, 99]);
  for (const requested of [['1', '1'], ['0'], ['100'], ['q58']]) {
    assert.throws(() => tpcdsQueryIds(requested), /unique TPC-DS query IDs/);
  }

  const tables = Object.entries(tpcdsSf1Tables).map(([name, count]) => ({
    name,
    count,
  }));
  checkTpcdsScale(1, tables);
  assert.throws(() => checkTpcdsScale(2, tables));
  assert.throws(() => checkTpcdsScale(1, tables.slice(1)));
});

test('preserves unusable Q58 averages and validates adjusted rows', () => {
  const columns = ['average', 'ss_dev', 'other'];
  const rows = [
    [null, '10', 'unchanged'],
    ['NaN', '10', 'unchanged'],
    ['0', '10', 'unchanged'],
  ];
  assert.deepEqual(tpcdsReferenceRows('q58', columns, rows), rows);
  assert.throws(
    () => tpcdsReferenceRows('q58', ['ss_dev'], [['10']]),
    /Missing Q58 reference average/,
  );
  assert.throws(
    () => tpcdsReferenceRows('q58', ['average', 'ss_dev'], [['2']]),
    /Missing Q58 reference column ss_dev/,
  );
});
