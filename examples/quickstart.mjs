import { SqlSession, memorySource } from 'iceberg-sql';

const session = new SqlSession().register(
  'events',
  memorySource(
    [
      { name: 'id', type: 'integer' },
      { name: 'category', type: 'string' },
    ],
    [
      [1, 'view'],
      [2, 'purchase'],
      [3, 'view'],
    ],
  ),
);

const result = await session.query(
  `
  SELECT category, count(*) AS total
  FROM events
  WHERE id >= $1
  GROUP BY category
  ORDER BY category
`,
  { parameters: [2] },
);
console.log(result.rows);
