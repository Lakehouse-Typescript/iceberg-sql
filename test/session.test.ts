import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqlSession, decimal, memoryTable } from '../src/index.ts';

function session(): SqlSession {
  return new SqlSession().register('orders', memoryTable([
    { name: 'id', type: 'integer' }, { name: 'customer', type: 'string' },
  ], [[1, 'a'], [2, 'b'], [3, null], [4, 'a']])).register('items', memoryTable([
    { name: 'order_id', type: 'integer' }, { name: 'price', type: 'decimal' },
  ], [[1, decimal('2.15')], [1, decimal('3.20')], [2, null], [4, decimal('19.25')]]));
}

test('projects, filters, and stops a parameterized streaming scan', async () => {
  const db = session();
  const sql = 'SELECT id FROM orders WHERE id > $1 LIMIT 2';
  const { rows } = db.stream(sql, { parameters: [1] });
  const result = [];
  for await (const row of rows) result.push(row);
  assert.deepEqual(result, [[2], [3]]);
  assert.equal(db.explain(sql, { parameters: [1] }).operator, 'Limit');
});

test('aggregates exact decimals across a left join with null extension', async () => {
  const { rows } = await session().query(`
    SELECT o.id, count(i.order_id) AS n, sum(price) AS total
    FROM orders o LEFT JOIN items i ON o.id = i.order_id
    GROUP BY o.id ORDER BY o.id
  `);
  assert.deepEqual(rows, [[1, 2n, decimal('5.35')], [2, 1n, null], [3, 0n, null], [4, 1n, decimal('19.25')]]);
});

test('evaluates a scalar aggregate and an anti join over correlated subqueries', async () => {
  const db = session();
  const { rows } = await db.query(`
    SELECT id FROM orders o
    WHERE (SELECT sum(price) FROM items i WHERE i.order_id = o.id) > 4.00
      AND NOT EXISTS (SELECT * FROM items i WHERE i.order_id = o.id AND i.price > 10.0)
  `);
  assert.deepEqual(rows, [[1]]);
});

test('preserves unknown IN results when the subquery produces NULL', async () => {
  const { rows } = await session().query(`SELECT id, id NOT IN (SELECT order_id FROM items WHERE price IS NULL) AS result,
    id NOT IN (SELECT NULL FROM items) AS unknown FROM orders ORDER BY id`);
  assert.deepEqual(rows, [[1, true, null], [2, false, null], [3, true, null], [4, true, null]]);
});

test('correlated EXISTS with inequality recognizes distinct witnesses and ignores NULL', async () => {
  const db = new SqlSession().register('pairs', memoryTable([
    { name: 'k', type: 'integer' }, { name: 'v', type: 'string' },
  ], [[1, 'a'], [1, 'b'], [1, null], [2, 'a'], [2, null]]));
  const { rows } = await db.query(`SELECT p.k, p.v FROM pairs p
    WHERE EXISTS (SELECT * FROM pairs q WHERE q.k = p.k AND q.v <> p.v)
    ORDER BY p.k, p.v`);
  assert.deepEqual(rows, [[1, 'a'], [1, 'b']]);
});
