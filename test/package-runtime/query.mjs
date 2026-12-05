import {
  SqlSession, decimal, formatDecimal, getSqlErrorCode, memorySource,
} from 'iceberg-sql';

export async function exercisePackage() {
  const table = memorySource([
    { name: 'id', type: 'bigint' },
    { name: 'region', type: 'string' },
    { name: 'amount', type: 'decimal', icebergType: 'decimal(12,2)' },
  ], [
    [9_007_199_254_740_993n, 'eu', decimal('12.50')],
    [9_007_199_254_740_994n, 'eu', decimal('0.75')],
    [9_007_199_254_740_995n, 'us', decimal('40.00')],
  ]);
  const db = new SqlSession({ access: 'restricted' }).register('sales', table);
  const options = {
    parameters: ['eu'],
    signal: new AbortController().signal,
  };
  const sql = 'SELECT id, amount FROM sales WHERE region = $1 ORDER BY id';
  const stream = await db.stream(sql, options);
  const rows = [];
  for await (const [id, amount] of stream.rows) {
    rows.push([String(id), formatDecimal(amount)]);
  }
  const total = await db.query(
    'SELECT SUM(amount) FROM sales WHERE region = $1', options,
  );
  const profile = await db.explainAnalyze(sql, options);
  const regex = await db.query(
    "SELECT REGEXP_LIKE('αβ', r'(?i)\\p{L}+'), " +
      "REGEXP_LIKE($1, r'\\R'), " +
      "REGEXP_REPLACE('ref-7', r'(\\d+)', 'X$1')",
    { parameters: ['\r\n'], signal: options.signal },
  );
  let denied;
  try {
    await db.query('SELECT * FROM sales.snapshots');
  } catch (error) {
    denied = getSqlErrorCode(error);
  }
  return {
    rows,
    total: formatDecimal(total.rows[0][0]),
    profiledRows: String(profile.outputRows),
    regex: regex.rows[0],
    denied,
  };
}
