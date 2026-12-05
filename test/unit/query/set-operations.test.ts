import type { Column, IcebergColumn } from '../../../src/index.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { SqlSession, decimal, memorySource } from '../../../src/index.ts';

test('set operators resolve precedence and compare promoted values and NULLs', async () => {
  const db = new SqlSession();
  assert.deepEqual(
    (
      await db.query(
        'SELECT 2 AS n UNION SELECT 1 INTERSECT SELECT 3 ORDER BY n',
      )
    ).rows,
    [[2]],
  );
  assert.deepEqual(
    (await db.query(
      'SELECT 2 AS n UNION ALL SELECT 1 ORDER BY n + 1',
    )).rows,
    [[1], [2]],
  );
  assert.deepEqual(
    (await db.query(
      'SELECT 1 AS n UNION ALL SELECT 2 ORDER BY 1 LIMIT 0',
    )).rows,
    [],
  );
  await assert.rejects(
    db.query('SELECT 1 AS n UNION ALL SELECT 2 ORDER BY 2'),
    { sqlCode: 'INVALID_ARGUMENT', message: /ORDER BY position/ },
  );
  assert.deepEqual(
    (
      await db.query(
        'VALUES (NULL),(1),(1),(2) EXCEPT ALL VALUES (NULL),(1) ' +
          'ORDER BY 1 DESC',
      )
    ).rows,
    [[2], [1]],
  );
  assert.deepEqual(
    (
      await db.query(
        'VALUES (1),(1),(2),(NULL) EXCEPT VALUES (2) ORDER BY 1',
      )
    ).rows,
    [[null], [1]],
  );
  assert.deepEqual(
    (
      await db.query(
        'VALUES (1),(1),(2),(NULL) INTERSECT VALUES (1),(1),(NULL) ORDER BY 1',
      )
    ).rows,
    [[null], [1]],
  );
  assert.deepEqual(
    (
      await db.query(
        'VALUES (NULL),(1),(1),(2) INTERSECT ALL VALUES ' +
          '(NULL),(1.00),(1.00),(1.00) ORDER BY 1 NULLS FIRST',
      )
    ).rows,
    [[null], [decimal('1.00')], [decimal('1.00')]],
  );
  assert.deepEqual(
    (
      await db.query(
        '(SELECT 2 AS n UNION SELECT 1 ORDER BY n LIMIT 1) UNION ALL SELECT 3',
      )
    ).rows,
    [[1], [3]],
  );
  assert.deepEqual(
    (await db.query('SELECT 2 IN (SELECT 1 UNION ALL SELECT 2)')).rows,
    [[true]],
  );
  assert.deepEqual(
    (
      await db.query(
        'SELECT 2 IN ((SELECT 1 LIMIT 1) UNION ALL SELECT 2), ((SELECT 5) + 1)',
      )
    ).rows,
    [[true, 6]],
  );
  await assert.rejects(
    db.query('SELECT 1 UNION SELECT 1, 2'),
    /same number of columns/,
  );
  await assert.rejects(
    db.query("SELECT 1 UNION SELECT 'one'"),
    /Invalid integer/,
  );
});

test('set operation pagination uses the same NULL ordering as SELECT', async () => {
  const db = new SqlSession();
  const input = 'SELECT 1 AS n UNION ALL SELECT NULL';
  for (const { order, expected } of [
    { order: 'ASC', expected: null },
    { order: 'DESC', expected: 1 },
    { order: 'ASC NULLS LAST', expected: 1 },
    { order: 'DESC NULLS FIRST', expected: null },
  ]) {
    const page = `ORDER BY n ${order} LIMIT 1`;
    assert.deepEqual((await db.query(`${input} ${page}`)).rows, [[expected]]);
    assert.deepEqual(
      (await db.query(`SELECT n FROM (${input}) AS t ${page}`)).rows,
      [[expected]],
    );
  }
});

test('set operations normalize nested struct names and promote map values', async () => {
  const fields = (
    name: string,
    key: string,
    value: string,
  ): IcebergColumn => ({
    name: 'item',
    type: 'struct',
    icebergFieldType: {
      type: 'struct',
      fields: [{ name, type: { type: 'map', key, value } }],
    },
  });
  const db = new SqlSession()
    .register('ints', memorySource([fields('Amounts', 'int', 'int')], [
      [{ kind: 'struct', fields: {
        Amounts: { kind: 'map', entries: [[1, 2]] },
      } }],
    ]))
    .register('decimals', memorySource([
      fields('amounts', 'long', 'decimal(4,1)'),
    ], [
      [{ kind: 'struct', fields: {
        amounts: { kind: 'map', entries: [[1n, decimal('2.0')]] },
      } }],
    ]))
    .register('mismatched', memorySource([fields('other', 'int', 'int')], []));
  const result = await db.query(
    'SELECT item FROM ints UNION SELECT item FROM decimals',
  );
  assert.deepEqual(result.rows, [[{
    kind: 'struct',
    fields: { Amounts: { kind: 'map', entries: [[1n, decimal('2.0')]] } },
  }]]);
  await assert.rejects(
    db.query('SELECT item FROM ints UNION ALL SELECT item FROM mismatched'),
    /struct fields must match/,
  );
});

test('a limit on UNION ALL can finish before opening the second input', async () => {
  const columns: readonly Column[] = [{ name: 'n', type: 'integer' }];
  const db = new SqlSession()
    .register('first', memorySource(columns, [[1]]))
    .register('second', {
      columns,
      scan() {
        assert.fail('second input should remain unopened');
      },
    });
  assert.deepEqual(
    (
      await db.query(
        'SELECT n FROM first UNION ALL SELECT n FROM second LIMIT 1',
      )
    ).rows,
    [[1]],
  );
});

test('a limit on INTERSECT stops inside the current input batch', async () => {
  const columns: readonly Column[] = [{ name: 'n', type: 'integer' }];
  const reads: number[] = [];
  let closed = false;
  const db = new SqlSession()
    .register('first', {
      columns,
      async *scan() {
        try {
          yield {
            rowCount: 4,
            vectors: [{ get(index) { reads.push(index); return index; } }],
          };
        } finally {
          closed = true;
        }
      },
    })
    .register('second', memorySource(columns, [[2], [3]]));
  const sql = 'SELECT n FROM first INTERSECT SELECT n FROM second LIMIT 1';
  assert.deepEqual((await db.query(sql)).rows, [[2]]);
  assert.deepEqual(reads, [0, 1, 2]);
  assert(closed);
});

test('set operations coerce compatible strings before comparing rows',
  async () => {
    const sql = new SqlSession();
    const union = await sql.query("SELECT 1 AS n UNION SELECT '2' ORDER BY n");
    assert.equal(union.columns[0]?.type, 'bigint');
    assert.deepEqual(union.rows, [[1n], [2n]]);
    assert.deepEqual((await sql.query(
      "SELECT '1' INTERSECT SELECT 1",
    )).rows, [[1n]]);
    assert.deepEqual((await sql.query(
      "SELECT 1 EXCEPT SELECT '01'",
    )).rows, []);
    assert.deepEqual((await sql.query(
      "SELECT 1.25 UNION ALL SELECT '2.5'",
    )).rows, [[1.25], [2.5]]);
  },
);
