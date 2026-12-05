import assert from 'node:assert/strict';
import { test } from 'node:test';
import { date, memorySource, SqlSession } from '../../../src/index.ts';

test('resolves CURRENT_DATE without projecting a source column', async () => {
  const session = new SqlSession().register(
    'items',
    memorySource([{ name: 'id', type: 'integer' }], [[1], [2]]),
  );

  const result = await session.query('SELECT CURRENT_DATE FROM items');
  assert.equal(result.columns[0]?.type, 'date');
  assert.equal(result.rows.length, 2);
  const [first, second] = result.rows.map(([value]) => value);
  assert(first !== null && typeof first === 'object' && first.kind === 'date');
  assert.deepEqual(second, first);
});

test('uses a source column named CURRENT_DATE when one exists', async () => {
  const session = new SqlSession().register(
    'items',
    memorySource(
      [{ name: 'current_date', type: 'date' }],
      [[date('2024-01-02')]],
    ),
  );

  assert.deepEqual(
    (await session.query('SELECT CURRENT_DATE FROM items')).rows,
    [[date('2024-01-02')]],
  );
});
