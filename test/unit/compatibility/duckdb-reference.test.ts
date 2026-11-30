import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compareDuckDbFloat,
} from '../../../benchmarks/common/duckdb-reference.ts';
import { tpcdsReferenceRows } from '../../../benchmarks/tpcds/workloads.ts';
import { decimal } from '../../../src/index.ts';

test('DuckDB float checks account for Spark decimal rounding', () => {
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
