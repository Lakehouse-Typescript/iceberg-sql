import assert from 'node:assert/strict';

export const tpcdsSf1Tables = {
  call_center: 6,
  catalog_page: 11718,
  catalog_returns: 144067,
  catalog_sales: 1441548,
  customer: 100000,
  customer_address: 50000,
  customer_demographics: 1920800,
  date_dim: 73049,
  household_demographics: 7200,
  income_band: 20,
  inventory: 11745000,
  item: 18000,
  promotion: 300,
  reason: 75,
  ship_mode: 20,
  store: 12,
  store_returns: 287514,
  store_sales: 2880404,
  time_dim: 86400,
  warehouse: 5,
  web_page: 60,
  web_returns: 71763,
  web_sales: 719384,
  web_site: 30,
};

export const tpcdsReleaseQueries: readonly number[] = [
  2, 3, 4, 5, 6, 7, 8, 9, 15, 16, 18, 19, 20, 21, 24, 25, 26, 30, 31, 32, 33,
  34, 36, 37, 38, 39, 40, 42, 44, 45, 46, 49, 52, 53, 56, 57, 58, 61, 62, 63,
  68, 71, 75, 77, 80, 83, 91, 92, 95, 98,
];

export function tpcdsQueryIds(
  requested: readonly string[],
): readonly number[] {
  if (!requested.length) {
    return tpcdsReleaseQueries;
  }
  const ids = requested.map(Number);
  if (
    new Set(ids).size !== ids.length ||
    ids.some((id) => !Number.isInteger(id) || id < 1 || id > 99)
  ) {
    throw new Error('Provide unique TPC-DS query IDs between 1 and 99');
  }
  return ids;
}

export function checkTpcdsScale(
  scale: number,
  tables: readonly { name: string; count: number }[],
): void {
  assert.equal(scale, 1);
  assert.equal(tables.length, Object.keys(tpcdsSf1Tables).length);
  assert.deepEqual(
    Object.fromEntries(tables.map(({ name, count }) => [name, count])),
    tpcdsSf1Tables,
  );
}

export function tpcdsReferenceRows(
  query: string,
  columns: readonly string[],
  rows: readonly (readonly (string | null)[])[],
): readonly (readonly (string | null)[])[] {
  if (query !== 'q58') {
    return rows;
  }
  const averageColumn = columns.indexOf('average');
  assert(averageColumn >= 0, 'Missing Q58 reference average');
  const shareColumns = new Set(['ss_dev', 'cs_dev', 'ws_dev']);
  return rows.map((row) => {
    const average = row[averageColumn];
    if (average == null) {
      return row;
    }
    const unrounded = Number(average);
    const rounded = Number(unrounded.toFixed(6));
    if (!Number.isFinite(rounded) || rounded === 0) {
      return row;
    }
    // The shares divide by the average, which Spark rounds to scale 6.
    const adjustment = unrounded / rounded;
    return columns.map((column, index) => {
      const value = row[index];
      assert(value !== undefined, `Missing Q58 reference column ${column}`);
      return value !== null && shareColumns.has(column)
        ? String(Number(value) * adjustment)
        : value;
    });
  });
}
