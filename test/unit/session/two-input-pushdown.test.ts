import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Column } from '../../../src/index.ts';
import { memorySource, SqlSession } from '../../../src/index.ts';

test('pushes single-input predicates below inner joins', async () => {
  const columns: Column[] = [
    { name: 'id', type: 'integer' },
    { name: 'flag', type: 'integer' },
  ];
  const rows = [[1, 1], [1, 0], [2, 1], [null, 1]];
  const sql = new SqlSession()
    .register('a', memorySource(columns, rows))
    .register('b', memorySource(columns, rows));
  for (const side of ['a', 'b']) {
    const query =
      `SELECT count(*) FROM a JOIN b ON a.id = b.id WHERE ${side}.flag = 1`;
    assert.deepEqual((await sql.query(query)).rows, [[3n]]);
    const plan = await sql.explain(query);
    const findJoin = (step: typeof plan): typeof plan | undefined => {
      if (step.operator === 'HashJoin') {
        return step;
      }
      return step.inputs?.map(findJoin).find(Boolean);
    };
    const join = findJoin(plan);
    assert.ok(join);
    assert.equal(join.inputs?.[side === 'a' ? 0 : 1]?.operator, 'Filter');
  }
  const leftJoin =
    'SELECT count(*) FROM a LEFT JOIN b ON a.id = b.id ' +
    'WHERE b.flag = 1';
  assert.deepEqual((await sql.query(leftJoin)).rows, [[3n]]);
});
