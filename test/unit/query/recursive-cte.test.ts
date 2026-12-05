import type { Column, IcebergColumn } from '../../../src/index.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { SqlSession, decimal, memorySource } from '../../../src/index.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import { resolveLimits } from '../../../src/runtime/limits.ts';
import { recursiveRelation } from '../../../src/session/recursive-cte.ts';
import type { IcebergNestedType } from '../../../src/table-source/source.ts';

const countUp =
  'WITH RECURSIVE walk(n) AS (SELECT 1 UNION ALL SELECT n + ' +
  '1 FROM walk WHERE n < 4)';

test('recursive bindings use previous-round rows and expose stable column names and types', async () => {
  const db = new SqlSession();
  assert.deepEqual(
    (await db.query(`${countUp} SELECT walk.n FROM walk ORDER BY n DESC`))
      .rows,
    [[4], [3], [2], [1]],
  );
  assert.deepEqual(
    (
      await db.query(`WITH RECURSIVE powers AS (
    SELECT CAST(1 AS BIGINT) AS n UNION ALL
    SELECT x.n + y.n FROM powers x JOIN powers y ON x.n = y.n WHERE x.n < 4
  ), selected AS (SELECT n FROM powers WHERE n > 1)
  SELECT a.n, b.n FROM selected a JOIN powers b USING (n) ORDER BY a.n`)
    ).rows,
    [
      [2n, 2n],
      [4n, 4n],
    ],
  );
  assert.deepEqual(
    (
      await db.query(
        'WITH RECURSIVE d(n) AS (\n' +
          '    SELECT CAST(0 AS DECIMAL(10,2)) UNION ALL SELECT ' +
          'CAST(n + 0.50 AS DECIMAL(10,2)) FROM d WHERE n < 1\n' +
          '  ) SELECT * FROM d',
      )
    ).rows,
    [[decimal('0.00')], [decimal('0.50')], [decimal('1.00')]],
  );
  assert.deepEqual(
    (
      await db.query(`WITH RECURSIVE t(n) AS (
    SELECT 1 UNION ALL SELECT NULL FROM t WHERE n IS NOT NULL
  ) SELECT * FROM t`)
    ).rows,
    [[1], [null]],
  );
});

test('recursive scopes respect shadowing and bind local helpers and subqueries for each round', async () => {
  const columns: readonly Column[] = [{ name: 'n', type: 'integer' }];
  const db = new SqlSession().register(
    'app.walk',
    memorySource(columns, [[1]]),
  );
  assert.deepEqual(
    (
      await db.query(
        'WITH RECURSIVE walk(n) AS (\n' +
          '    WITH seed AS (SELECT n FROM app.walk)\n' +
          '    SELECT n FROM seed UNION ALL\n' +
          '    (WITH local_step AS (SELECT n + 1 AS n FROM walk ' +
          'WHERE n < 3) SELECT n FROM local_step)\n' +
          '  ) SELECT * FROM walk',
      )
    ).rows,
    [[1], [2], [3]],
  );
  assert.deepEqual(
    (
      await db.query(`WITH RECURSIVE t(n) AS (
    SELECT 1 UNION ALL SELECT (SELECT n + 1 FROM t WHERE n < 3)
  ) SELECT * FROM t LIMIT 4`)
    ).rows,
    [[1], [2], [3], [null]],
  );
  assert.deepEqual(
    (
      await db.query(`WITH RECURSIVE t AS (
    WITH t AS (SELECT 10 AS n) SELECT n FROM t
  ) SELECT * FROM t`)
    ).rows,
    [[10]],
  );
  assert.deepEqual(
    (
      await db.query(`WITH t AS (SELECT 1 AS n)
    SELECT * FROM (WITH t AS (SELECT n + 1 AS n FROM t) SELECT * FROM t) s`)
    ).rows,
    [[2]],
  );
});

test('reuses nested recursive bindings and helpers across recursive rounds', async () => {
  const db = new SqlSession();
  assert.deepEqual((await db.query(`WITH reused(n) AS (SELECT 3 AS n)
    SELECT left_row.n + right_row.n
    FROM reused left_row JOIN reused right_row ON left_row.n = right_row.n`))
    .rows, [[6]]);

  assert.deepEqual((await db.query(`WITH RECURSIVE outer_walk(n) AS (
    SELECT 1 UNION ALL
    (WITH RECURSIVE inner_walk(n) AS (
      SELECT 1 UNION ALL SELECT n + 1 FROM inner_walk WHERE n < 2
    ) SELECT n + 1 FROM outer_walk WHERE n < 2)
  ) SELECT n FROM outer_walk`)).rows, [[1], [2]]);

  assert.deepEqual((await db.query(`WITH RECURSIVE outer_walk(n) AS (
    SELECT 1 UNION ALL
    (WITH RECURSIVE inner_walk(n) AS (
      SELECT outer_walk.n + 1 FROM outer_walk WHERE outer_walk.n < 2
      UNION ALL SELECT n + 1 FROM inner_walk WHERE n < 2
    ) SELECT n FROM inner_walk)
  ) SELECT n FROM outer_walk`)).rows, [[1], [2]]);

  assert.deepEqual((await db.query(`WITH RECURSIVE outer_walk(n) AS (
    SELECT 1 UNION ALL
    (WITH RECURSIVE helper(n) AS (SELECT n FROM outer_walk),
      inner_walk(n) AS (
        SELECT n + 1 FROM helper WHERE n < 2
        UNION ALL SELECT n + 1 FROM inner_walk WHERE n < 2
      ) SELECT n FROM inner_walk)
  ) SELECT n FROM outer_walk`)).rows, [[1], [2]]);

  assert.deepEqual((await db.query(`WITH RECURSIVE seed(n) AS (
    SELECT 1
  ), outer_walk(n) AS (
    SELECT 1 UNION ALL
    SELECT outer_walk.n + seed.n FROM outer_walk JOIN seed ON TRUE
    WHERE outer_walk.n < 2
  ) SELECT n FROM outer_walk`)).rows, [[1], [2]]);
});

test('recursive execution streams rows through an outer limit and closes inputs on cancellation', async () => {
  const columns: readonly Column[] = [{ name: 'n', type: 'integer' }];
  let scans = 0;
  let closed = 0;
  const db = new SqlSession().register('source', {
    columns,
    async *scan() {
      scans++;
      try {
        yield { rowCount: 1, vectors: [{ get: () => 1 }] };
        assert.fail(
          'The reader should close the source after the anchor row',
        );
      } finally {
        closed++;
      }
    },
  });
  const loop =
    'WITH RECURSIVE walk(n) AS (SELECT n FROM source UNION ALL ' +
    'SELECT n + 1 FROM walk) SELECT n FROM walk';
  assert.deepEqual((await db.query(loop + ' LIMIT 0')).rows, []);
  assert.equal(scans, 0);
  assert.deepEqual((await db.query(loop + ' LIMIT 1')).rows, [[1]]);
  assert.equal(scans, 1);
  assert.equal(closed, 1);
  const stop = new AbortController();
  const iterator = (await db.stream(loop, { signal: stop.signal })).rows[
    Symbol.asyncIterator
  ]();
  assert.deepEqual((await iterator.next()).value, [1]);
  stop.abort(new Error('traversal cancelled'));
  await assert.rejects(iterator.next(), /traversal cancelled/);
  assert.equal(closed, 2);
  assert.deepEqual(
    (
      await db.query(`WITH RECURSIVE t(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM t
  ) SELECT n FROM t OFFSET 2 FETCH NEXT 2 ROWS ONLY`)
    ).rows,
    [[3], [4]],
  );
  assert.deepEqual(
    (
      await db.query(`WITH RECURSIVE t(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM t
  ), s AS (SELECT n FROM t) SELECT n FROM s LIMIT 3`)
    ).rows,
    [[1], [2], [3]],
  );
});

test('recursive execution accepts exhaustion at the configured depth and reports longer traversals', async () => {
  const db = new SqlSession();
  const bounded = (
    end: number,
  ) => `WITH RECURSIVE t(n) MAX RECURSION LEVEL 2 AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < ${end}
  ) SELECT * FROM t`;
  assert.deepEqual((await db.query(bounded(2))).rows, [[1], [2]]);
  await assert.rejects(db.query(bounded(3)), /recursion level limit of 2/);
  await assert.rejects(
    db.query(`WITH RECURSIVE t(n) AS (
    SELECT 1 UNION ALL SELECT n + 1 FROM t
  ) SELECT * FROM t`),
    /recursion level limit of 100/,
  );
  assert.deepEqual(
    (
      await db.query(`WITH RECURSIVE t(n) MAX RECURSION LEVEL 0 AS (
    SELECT 1 WHERE FALSE UNION ALL SELECT n + 1 FROM t
  ) SELECT * FROM t`)
    ).rows,
    [],
  );
});

test('recursive row limits count the anchor and allow an exact fit', async () => {
  const sql = `${countUp} SELECT n FROM walk`;
  const fits = new SqlSession({ limits: { maxRecursionRows: 4 } });
  assert.deepEqual((await fits.query(sql)).rows, [[1], [2], [3], [4]]);
  const capped = new SqlSession({ limits: { maxRecursionRows: 3 } });
  await assert.rejects(capped.query(sql), {
    sqlCode: 'LIMIT_EXCEEDED', limitName: 'maxRecursionRows',
    limit: 3, actual: 4,
  });
  assert.deepEqual((await capped.query(`${sql} LIMIT 3`)).rows,
    [[1], [2], [3]]);
});

test('the session recursion ceiling applies during analysis and writes', async () => {
  const sql = countUp.replace('walk(n) AS', 'walk(n) MAX RECURSION LEVEL 4 AS')
    + ' SELECT n FROM walk';
  const db = new SqlSession({ limits: { maxRecursionLevel: 2 } });
  const limit = {
    sqlCode: 'LIMIT_EXCEEDED', limitName: 'maxRecursionLevel',
    limit: 2, actual: 3,
  };
  await assert.rejects(db.explainAnalyze(sql), limit);
  await assert.rejects(db.query(sql), limit);
  await assert.rejects(db.query(sql.replace('LEVEL 4', 'LEVEL 1')), {
    ...limit, limit: 1, actual: 2,
  });

  let published = false;
  db.attachCatalog('lake', {
    listNamespaces: () => [],
    listTables: () => [],
    async loadTable() {
      return assert.fail('The recursive CTE has no catalog tables');
    },
    async createTableAs(_id, _definition, rows) {
      await Array.fromAsync(rows);
      published = true;
      return {};
    },
  });
  await assert.rejects(db.execute(`CREATE TABLE result AS ${sql}`), limit);
  assert.equal(published, false);
});

test('recursive binding rejects invalid anchors, operand types and reference positions', async () => {
  const db = new SqlSession();
  const query = (body: string) =>
    db.query(`WITH RECURSIVE t(n) AS (${body}) SELECT * FROM t`);
  await assert.rejects(
    db.query('WITH t AS (SELECT 1), t AS (SELECT 2) SELECT * FROM t'),
    /Duplicate CTE: t/,
  );
  await assert.rejects(
    db.query(
      'WITH RECURSIVE t(one) AS (SELECT 1, 2 UNION ALL ' +
        'SELECT one + 1, 2 FROM t) SELECT * FROM t',
    ),
    /requires one alias per output column/,
  );
  assert.deepEqual(
    (await query('SELECT 1 UNION SELECT n FROM t')).rows,
    [[1]],
  );
  await assert.rejects(
    query('SELECT n FROM t UNION ALL SELECT 1'),
    /anchor/,
  );
  await assert.rejects(query('SELECT n FROM t'), /requires an anchor/);
  await assert.rejects(
    query(
      'WITH ref AS (SELECT n FROM t) SELECT 1 UNION ALL SELECT n FROM ref',
    ),
    /anchor/,
  );
  await assert.rejects(
    query('SELECT 1 UNION ALL SELECT n, n FROM t'),
    /same number of columns/,
  );
  await assert.rejects(
    query('SELECT 1 UNION ALL SELECT CAST(n AS BIGINT) FROM t'),
    /requires matching types/,
  );
  await assert.rejects(
    query('SELECT NULL UNION ALL SELECT 1 FROM t'),
    /requires matching types/,
  );
  await assert.rejects(
    query(
      'SELECT CAST(1 AS DECIMAL(10,2)) UNION ALL SELECT CAST(n ' +
        'AS DECIMAL(12,2)) FROM t',
    ),
    /requires matching types/,
  );
  await assert.rejects(
    query('SELECT 1 UNION ALL SELECT MIN(n) FROM t'),
    /aggregation/,
  );
  await assert.rejects(
    query('SELECT 1 UNION ALL SELECT ROW_NUMBER() OVER (ORDER BY n) FROM t'),
    /window functions/,
  );
  await assert.rejects(
    query('SELECT 1 UNION ALL (SELECT n FROM t ORDER BY n)'),
    /ORDER BY/,
  );
  await assert.rejects(
    query(
      'SELECT 1 UNION ALL SELECT n FROM (SELECT 1 AS k) a LEFT JOIN t ON TRUE',
    ),
    /LEFT JOIN/,
  );
  await assert.rejects(
    query(
      'SELECT 1 UNION ALL SELECT n FROM t RIGHT JOIN (SELECT 1 AS k) a ON TRUE',
    ),
    /RIGHT JOIN/,
  );
  await assert.rejects(
    query(
      'SELECT 1 UNION ALL SELECT n FROM t FULL JOIN (SELECT 1 AS k) a ON TRUE',
    ),
    /FULL JOIN/,
  );
  assert.deepEqual(
    (
      await query(
        'SELECT 1 UNION ALL SELECT n + 1 FROM t LEFT JOIN (SELECT ' +
          '1 AS k) a ON FALSE WHERE n < 2',
      )
    ).rows,
    [[1], [2]],
  );
});

test('recursive operator profiles include the loops and rows from every evaluation of the step', async () => {
  const db = new SqlSession();
  const profile = await db.explainAnalyze(`${countUp} SELECT n FROM walk`);
  const union = profile.inputs?.[0];
  assert.equal(union?.operator, 'RecursiveUnion');
  assert.equal(union.outputRows, 4n);
  assert.equal(union.inputs?.[0]?.outputRows, 1n);
  assert.equal(union.inputs?.[1]?.outputRows, 3n);
  assert.equal(union.inputs?.[1]?.loops, 4n);
});

test('recursive bindings compare nested Iceberg field types', () => {
  const relation = (type: IcebergNestedType): Relation => ({
    columns: [{
      name: 'nested',
      type: 'struct',
      icebergType: 'struct',
      icebergFieldType: type,
    }],
    plan: { operator: 'Values' },
    async *rows() {},
  });
  const bind = (left: IcebergNestedType, right: IcebergNestedType) =>
    recursiveRelation(
      'nested', relation(left), () => relation(right),
      resolveLimits(undefined), undefined, true,
    );
  const structure: IcebergNestedType = {
    type: 'struct',
    fields: [{
      name: 'items',
      type: { type: 'list', element: 'long' },
    }],
  };
  const mapping: IcebergNestedType = {
    type: 'map',
    key: 'string',
    value: {
      type: 'struct',
      fields: [{ name: 'score', type: 'decimal(8, 2)' }],
    },
  };

  assert.equal(bind(structure, structuredClone(structure)).columns[0]?.type,
    'struct');
  assert.equal(bind(
    { type: 'list', element: structure },
    { type: 'list', element: structuredClone(structure) },
  ).columns[0]?.type, 'struct');
  assert.equal(bind(mapping, structuredClone(mapping)).columns[0]?.type,
    'struct');
  assert.throws(
    () => bind(structure, {
      type: 'struct', fields: [{ name: 'other', type: 'int' }],
    }),
    /requires matching types/,
  );
  assert.throws(
    () => bind(
      { type: 'list', element: 'int' },
      { type: 'list', element: 'long' },
    ),
    /requires matching types/,
  );
  assert.throws(
    () => bind(mapping, { ...mapping, key: 'long' }),
    /requires matching types/,
  );
});

test('recursive bindings widen timestamp precision and run without memory scope', async () => {
  const anchorColumns: readonly IcebergColumn[] = [{
    name: 'value', type: 'timestamp', icebergType: 'timestamp',
  }];
  const stepColumns: readonly IcebergColumn[] = [{
    name: 'value', type: 'timestamp', icebergType: 'timestamp_ns',
  }];
  const anchor: Relation = {
    columns: anchorColumns,
    plan: { operator: 'Values' },
    async *rows() {
      yield [1];
    },
  };
  const recursive = recursiveRelation(
    'timestamps',
    anchor,
    (previous) => ({
      columns: stepColumns,
      plan: { operator: 'Values' },
      async *rows(signal) {
        for await (const [value] of previous.rows(signal)) {
          if (value === 1) {
            yield [2];
          }
        }
      },
    }),
    resolveLimits(undefined),
    undefined,
    true,
  );

  assert.equal(recursive.columns[0]?.icebergType, 'timestamp_ns');
  assert.deepEqual(await Array.fromAsync(recursive.rows()), [[1], [2]]);
});
