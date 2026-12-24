export const countries = ['DE', 'US', 'JP', 'VN'];
export const schema = {
  type: 'struct',
  'schema-id': 0,
  fields: [
    { id: 1, name: 'id', type: 'long', required: true },
    { id: 2, name: 'customer_id', type: 'long', required: true },
    { id: 3, name: 'country', type: 'string', required: true },
    { id: 4, name: 'amount', type: 'decimal(24,2)', required: true },
  ],
};

export function* orders(size) {
  for (let i = 0; i < size; i++) {
    yield {
      id: BigInt(i),
      customer_id: BigInt(i % 100000),
      country: countries[i % 4],
      amount: (i * 1.25).toFixed(2),
    };
  }
}

export function insert(size) {
  return `INSERT INTO orders SELECT id, id % 100000 AS customer_id,
        CASE WHEN id % 4 = 0 THEN 'DE' WHEN id % 4 = 1 THEN 'US'
          WHEN id % 4 = 2 THEN 'JP' ELSE 'VN' END AS country,
        id * 1.25 AS amount FROM range(${size})`;
}

export function workload(size, trials) {
  if (
    !Number.isSafeInteger(size) ||
    size < 4 ||
    size % 4 ||
    size > 1e9 ||
    !Number.isSafeInteger(trials) ||
    trials < 1
  ) {
    throw new RangeError('Invalid size or trial count');
  }
  const n = BigInt(size);
  const k = n / 4n;
  const sum = (n * (n - 1n)) / 2n;
  const sumJP = 2n * k * k;
  const money = (id) =>
    (id * 125n) / 100n + '.' + String((id * 125n) % 100n).padStart(2, '0');
  const steps = [];
  function add(phase, sql, expected) {
    steps.push({
      phase,
      sql,
      mutation: expected === undefined,
      expected: expected?.map((row) => row.map(String)),
    });
  }
  const aggregate = 'SELECT count(*), sum(id), sum(amount) FROM orders';
  const totals = [[n, sum, money(sum)]];
  add('insert', insert(size));
  add('append', '');
  add('aggregate', aggregate, totals);
  add(
    'group',
    'SELECT country, count(*), sum(id) FROM orders ' +
      'GROUP BY country ORDER BY country',
    countries
      .map((country, i) => [country, k, 2n * k * (k - 1n) + BigInt(i) * k])
      .sort(),
  );
  add(
    'join',
    `SELECT count(*), sum(o.id) FROM orders o JOIN direct_orders d
    ON o.id = d.id AND o.customer_id = d.customer_id
    AND o.country = d.country AND o.amount = d.amount`,
    [[n, sum]],
  );
  add('delete', "DELETE FROM orders WHERE country = 'JP'");
  add('afterDelete', aggregate, [[n - k, sum - sumJP, money(sum - sumJP)]]);
  add(
    'merge',
    `MERGE INTO orders AS t USING (
    SELECT 2 AS id, 2 AS customer_id, 'JP' AS country, 2.50 AS amount
    UNION ALL SELECT ${size}, 0, 'DE', 1.00
    UNION ALL SELECT 1, 1, 'US', 9.00
  ) AS s ON t.id = s.id
  WHEN MATCHED THEN UPDATE SET amount = s.amount
  WHEN NOT MATCHED THEN INSERT (id, customer_id, country, amount)
    VALUES (s.id, s.customer_id, s.country, s.amount)`,
  );
  add('afterMerge', aggregate, [
    [n - k + 2n, sum - sumJP + n + 2n, money(sum - sumJP + 9n)],
  ]);
  add(
    'changedRows',
    `SELECT id, customer_id, country, amount FROM orders
    WHERE id IN (1, 2, ${size}) ORDER BY id`,
    [
      [1, 1, 'US', '9.00'],
      [2, 2, 'JP', '2.50'],
      [n, 0, 'DE', '1.00'],
    ],
  );
  add('timeTravel', aggregate + ' VERSION AS OF __SNAPSHOT__', totals);
  return { size, trials, steps };
}
