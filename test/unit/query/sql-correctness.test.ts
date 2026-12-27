import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requireValue } from '../../../src/shared/require-value.ts';
import {
  SqlSession,
  date,
  decimal,
  icebergSource,
  memorySource,
  writableIcebergSource,
} from '../../../src/index.ts';
import type {
  Column,
  CountRequest,
  IcebergColumn,
  IcebergField,
  IcebergScanOptions,
  IcebergSnapshotMetadata,
  ScanPredicate,
} from '../../../src/index.ts';
import type {
  IcebergAppendTable,
  IcebergRow,
} from '../../../src/iceberg/write/writable-table-source.ts';
import type { SqlRow, SqlValue } from '../../../src/values/values.ts';
import { localFilters } from '../../../src/query/join/join.ts';
import { filterKeyLimit } from '../../../src/query/join/join-keys.ts';
import {
  estimateScanFilterRows,
  estimateSqlFilterRows,
} from '../../../src/query-plan/filter-estimate.ts';
import { lowerScan } from '../../../src/query-plan/plan.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import {
  applyOuterDimensionBeforeFanout,
} from '../../../src/session/session-from-optimizer.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import { loadPartitionProgram } from '../../helpers/fixture-values.ts';

function session(): SqlSession {
  const keys: readonly Column[] = [{ name: 'k', type: 'integer' }];
  return new SqlSession()
    .register('e', memorySource(keys, []))
    .register('b', memorySource(keys, [[1], [2], [null]]))
    .register(
      'r',
      memorySource(
        [...keys, { name: 'x', type: 'integer' }],
        [
          [1, 5],
          [1, 7],
          [3, 5],
        ],
      ),
    )
    .register(
      'd',
      memorySource([{ name: 'day', type: 'date' }], [[date('1998-01-01')]]),
    )
    .register('s', memorySource([{ name: 'k', type: 'string' }], [['1']]))
    .register(
      'f',
      memorySource([{ name: 'v', type: 'double' }], [[1], [1.5]]),
    );
}

test('normalizes negative zero in grouped projections', async () => {
  const { rows } = await session().query(
    'SELECT -0e0 AS z, COUNT(*) FROM b GROUP BY -0e0',
  );
  assert.deepEqual(rows, [[0, 3n]]);
});

test('hash joins preserve exact integral keys across numeric types', async () => {
  const sql = new SqlSession();
  const { rows } = await sql.query(
    'SELECT a.id FROM (VALUES (7), (9007199254740992), ' +
      '(9007199254740993)) a(id)\n' +
      '    JOIN (VALUES (7.00), (9007199254740993.00)) b(id) ON ' +
      'a.id = b.id ORDER BY a.id',
  );
  assert.deepEqual(rows, [[7n], [9007199254740993n]]);
});

test('outer joins mark null-extended output columns nullable', async () => {
  const left = memorySource(
    [{ name: 'id', type: 'integer', nullable: false }],
    [[1], [2]],
  );
  const right = memorySource(
    [
      { name: 'id', type: 'integer', nullable: false },
      { name: 'label', type: 'string', nullable: false },
    ],
    [[1, 'ok'], [3, 'extra']],
  );
  const sql = new SqlSession()
    .register('a', left)
    .register('b', right);

  const leftJoin = await sql.query(
    'SELECT * FROM a LEFT JOIN b USING (id)',
  );
  assert.deepEqual(leftJoin.rows, [[1, 'ok'], [2, null]]);
  assert.equal(
    leftJoin.columns.find(({ name }) => name === 'label')?.nullable,
    true,
  );

  const rightJoin = await sql.query(
    'SELECT a.*, b.* FROM a RIGHT JOIN b USING (id)',
  );
  assert.equal(rightJoin.columns[0]?.nullable, true);
  assert.equal(rightJoin.columns[1]?.nullable, false);
  assert.equal(rightJoin.columns[2]?.nullable, false);

  const fullJoin = await sql.query(
    'SELECT a.*, b.* FROM a FULL JOIN b USING (id)',
  );
  assert.equal(fullJoin.columns[0]?.nullable, true);
  assert.equal(fullJoin.columns[1]?.nullable, true);
  assert.equal(fullJoin.columns[2]?.nullable, true);

  const fullKey = await sql.query('SELECT * FROM a FULL JOIN b USING (id)');
  assert.equal(fullKey.columns[0]?.nullable, false);
  assert.deepEqual(fullKey.rows.toSorted((first, second) =>
    String(first[0]).localeCompare(String(second[0]))), [
    [1, 'ok'], [2, null], [3, 'extra'],
  ]);
  assert.equal(left.columns[0]?.nullable, false);
  assert.equal(right.columns[1]?.nullable, false);
});

test('keeps a left dimension join ahead of a fanout join', async () => {
  const sql = new SqlSession()
    .register('orders', memorySource([
      { name: 'id', type: 'integer' },
      { name: 'dimension_id', type: 'integer' },
    ], [[1, 10], [2, 20]]))
    .register('items', memorySource([
      { name: 'order_id', type: 'integer' },
      { name: 'item_id', type: 'integer' },
    ], [[1, 101], [1, 102], [2, 201]]))
    .register('dimensions', memorySource([
      { name: 'id', type: 'integer' },
      { name: 'label', type: 'string' },
    ], [[10, 'ten']]));

  const result = await sql.query(`
    SELECT o.id, d.label, i.item_id
    FROM orders o
    INNER JOIN items i ON o.id = i.order_id
    LEFT JOIN dimensions d ON o.dimension_id = d.id
    ORDER BY o.id, i.item_id
  `);
  assert.deepEqual(result.rows, [
    [1, 'ten', 101],
    [1, 'ten', 102],
    [2, null, 201],
  ]);

  const inputRelation = (columns: Relation['columns']): Relation => ({
    columns,
    plan: { operator: 'Scan' },
    async *rows() {},
  });
  const optimizerInputs: Relation[] = [
    inputRelation([
      { name: 'id', type: 'integer', qualifier: 'a' },
      { name: 'dimension_id', type: 'integer', qualifier: 'a' },
    ]),
    inputRelation([{ name: 'order_id', type: 'integer', qualifier: 'b' }]),
    inputRelation([
      { name: 'id', type: 'integer', qualifier: 'c' },
      { name: 'label', type: 'string', qualifier: 'c' },
    ]),
  ];
  const declined = (
    query: string,
    provided: readonly (Relation | undefined)[] = optimizerInputs,
  ) => {
    const statement = parseSql(query);
    if (statement.type !== 'select') {
      throw new Error('Expected a SELECT statement');
    }
    const complete: Relation[] = [];
    for (const input of provided) {
      if (!input) {
        return;
      }
      complete.push(input);
    }
    return applyOuterDimensionBeforeFanout(
      statement.from ?? [], complete, [], statement, 1_000,
    );
  };
  for (const query of [
    'SELECT a.id FROM a INNER JOIN b ON a.id = b.id',
    'SELECT * FROM a INNER JOIN b ON a.id = b.id ' +
      'LEFT JOIN c ON a.id = c.id',
    'SELECT a.id FROM a LEFT JOIN b ON a.id = b.id ' +
      'LEFT JOIN c ON a.id = c.id',
    'SELECT a.id FROM a INNER JOIN b ON a.id = b.id ' +
      'INNER JOIN c ON a.id = c.id',
    'SELECT a.id FROM a INNER JOIN b USING (id) ' +
      'LEFT JOIN c ON a.id = c.id',
    'SELECT a.id FROM a INNER JOIN b ON a.id = b.id ' +
      'LEFT JOIN c USING (id)',
  ]) {
    assert.equal(declined(query), undefined, query);
  }
  const baseQuery =
    'SELECT a.id FROM a INNER JOIN b ON a.id = b.order_id ' +
    'LEFT JOIN c ON a.dimension_id = c.id';
  assert.equal(
    declined(baseQuery, []),
    undefined,
  );
  const firstOptimizerInput = requireValue(
    optimizerInputs[0], 'Expected an optimizer input',
  );
  const thirdOptimizerInput = requireValue(
    optimizerInputs[2], 'Expected a third optimizer input',
  );
  assert.equal(declined(baseQuery, [
    firstOptimizerInput, undefined, thirdOptimizerInput,
  ]), undefined);
  assert.equal(declined(baseQuery, [
    firstOptimizerInput,
    requireValue(optimizerInputs[1], 'Expected a second optimizer input'),
    undefined,
  ]), undefined);
  assert.equal(
    declined(baseQuery.replace('SELECT a.id', 'SELECT missing')),
    undefined,
  );
  assert.equal(
    declined(baseQuery.replace('SELECT a.id', 'SELECT id')),
    undefined,
  );
  assert.equal(
    declined(baseQuery.replace('a.id = b.order_id', 'a.missing = b.order_id')),
    undefined,
  );
  assert.equal(
    declined(baseQuery.replace(
      'a.dimension_id = c.id', 'b.order_id = c.id',
    )),
    undefined,
  );
  assert.equal(
    declined(baseQuery.replace(
      'a.dimension_id = c.id', 'order_id = c.id',
    )),
    undefined,
  );
  assert.equal(
    declined(baseQuery.replace(
      'a.dimension_id = c.id',
      'a.dimension_id = (SELECT id FROM c)',
    )),
    undefined,
  );
  assert.equal(
    declined(baseQuery.replace(
      'a.dimension_id = c.id', 'CAST(a.id AS unsupported) = c.id',
    )),
    undefined,
  );

  const namespacedInputs: Relation[] = [
    inputRelation([
      { name: 'id', type: 'integer', qualifier: 'a', namespace: 'ns' },
      {
        name: 'dimension_id', type: 'integer', qualifier: 'a', namespace: 'ns',
      },
    ]),
    inputRelation([{
      name: 'order_id', type: 'integer', qualifier: 'b', namespace: 'ns',
    }]),
    inputRelation([
      { name: 'id', type: 'integer', qualifier: 'c', namespace: 'ns' },
      {
        name: 'dimension_id', type: 'integer', qualifier: 'c', namespace: 'ns',
      },
    ]),
  ];
  assert.ok(declined(
    'SELECT ns.a.id FROM ns.a INNER JOIN ns.b ON ' +
      'dimension_id = order_id LEFT JOIN ns.c ON ' +
      'ns.a.dimension_id = ns.c.id',
    namespacedInputs,
  ));
});

test('uses small subqueries as hash join build inputs without column stats', async () => {
  const columns: readonly Column[] = [{ name: 'id', type: 'integer' }];
  const rows = Array.from({ length: 256 }, (_, index) => [index + 1]);
  const events = memorySource(columns, rows);
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes: 1024 } })
    .register('facts', memorySource(columns, rows.slice(0, 128)))
    .register('events', { ...events, estimatedRows: undefined })
    .register('counted_events', events)
    .register('unknown_keys', {
      ...memorySource(columns, [[2]]),
      estimatedRows: undefined,
    });
  const cases: [input: string, expected: number[][]][] = [
    ['SELECT MIN(id) FROM events', [[1]]],
    ['VALUES (2) UNION ALL VALUES (3)', [[2], [3]]],
    ['VALUES (2), (3) ORDER BY 1', [[2], [3]]],
    ['SELECT id FROM events INTERSECT ALL VALUES (2)', [[2]]],
    ['VALUES (2), (3) EXCEPT ALL SELECT id FROM unknown_keys', [[3]]],
    ['SELECT id FROM events UNION ALL VALUES (3) LIMIT 1', [[1]]],
    ['SELECT id - 255 FROM counted_events OFFSET 255', [[1]]],
  ];
  for (const [input, expected] of cases) {
    const sql =
      'SELECT f.id FROM facts f JOIN (' + input + ') s(id) ' +
      'ON f.id = s.id ORDER BY f.id';
    assert.deepEqual((await db.query(sql)).rows, expected, sql);
  }
});

test('preserves multi-column set multiplicities and empty pages', async () => {
  const sql = new SqlSession();
  assert.deepEqual(
    (await sql.query(
      "VALUES (1, 'a'), (1, 'a'), (2, 'b') " +
        "UNION VALUES (1, 'a'), (3, 'c') ORDER BY 1",
    )).rows,
    [[1, 'a'], [2, 'b'], [3, 'c']],
  );
  assert.deepEqual(
    (await sql.query(
      "VALUES (1, 'a'), (1, 'a'), (2, 'b') " +
        "INTERSECT ALL VALUES (1, 'a') ORDER BY 1",
    )).rows,
    [[1, 'a']],
  );
  assert.deepEqual(
    (await sql.query(
      "VALUES (1, 'a'), (1, 'a'), (2, 'b') " +
        "EXCEPT ALL VALUES (1, 'a') ORDER BY 1",
    )).rows,
    [[1, 'a'], [2, 'b']],
  );
  assert.deepEqual(
    (await sql.query(
      'SELECT value FROM VALUES (1), (2) AS t(value) ORDER BY value LIMIT 0',
    )).rows,
    [],
  );
});

test('passes small hash key sets to an Iceberg-style probe and keeps outer rows', async () => {
  const columns: readonly Column[] = [{ name: 'id', type: 'bigint' }];
  const probe = memorySource(
    columns,
    [[1n], [2n], [9007199254740993n], [null]],
    2,
  );
  const pushed: (ScanPredicate | undefined)[] = [];
  const sql = new SqlSession()
    .register('probe', {
      ...probe,
      estimatedRows: 1000,
      supportsPredicatePushdown: true,
      scan(request) {
        pushed.push(request.where);
        return probe.scan(request);
      },
    })
    .register(
      'build',
      memorySource(columns, [[null], [2n], [9007199254740993n]]),
    );
  const on = 'FROM probe p JOIN build b ON p.id = b.id ORDER BY p.id';
  assert.deepEqual((await sql.query(`SELECT p.id ${on}`)).rows, [
    [2n],
    [9007199254740993n],
  ]);
  assert.deepEqual(pushed, [
    { op: 'in', column: ['id'], values: [2, 9007199254740993n] },
  ]);
  pushed.length = 0;
  assert.deepEqual(
    (
      await sql.query(
        `SELECT p.id ${on.replace('JOIN', 'LEFT JOIN')} NULLS LAST`,
      )
    ).rows,
    [[1n], [2n], [9007199254740993n], [null]],
  );
  assert.deepEqual(pushed, [undefined]);
});

test('pushes key sets from two joins to the same scan', async () => {
  const columns: readonly Column[] = [
    { name: 'part', type: 'integer', distinctValues: 500 },
    { name: 'supplier', type: 'integer', distinctValues: 500 },
    { name: 'amount', type: 'integer' },
  ];
  const facts = memorySource(columns, [
    [1, 2, 20],
    [1, 9, 99],
    [4, 2, 99],
    [null, null, 99],
  ]);
  const pushed: (ScanPredicate | undefined)[] = [];
  const key: readonly Column[] = [{ name: 'id', type: 'integer' }];
  const sql = new SqlSession()
    .register('facts', {
      ...facts,
      estimatedRows: 10_000,
      supportsPredicatePushdown: true,
      scan(request) {
        pushed.push(request.where);
        return facts.scan(request);
      },
    })
    .register('parts', memorySource(key, [[1]]))
    .register('suppliers', memorySource(key, [[2]]));
  const { rows } =
    await sql.query(`SELECT f.amount FROM facts f, parts p, suppliers s
    WHERE f.part = p.id AND f.supplier = s.id`);
  assert.deepEqual(rows, [[20]]);
  const [where] = pushed;
  assert(where?.op === 'and');
  assert.deepEqual(
    new Set(where.predicates),
    new Set([
      { op: 'in', column: ['part'], values: [1] },
      { op: 'in', column: ['supplier'], values: [2] },
    ]),
  );
});

test('tuple keys distinguish delimiters inside values', async () => {
  const sql = new SqlSession();
  const { rows } = await sql.query(
    'SELECT DISTINCT a, b\n' +
      "    FROM (VALUES ('x2:s', 'y'), ('x', '2:sy'), ('x2:s', " +
      "'y')) v(a, b) ORDER BY a",
  );
  assert.deepEqual(rows, [
    ['x', '2:sy'],
    ['x2:s', 'y'],
  ]);
});

test('validates ambiguous predicates before reducing the join projection', async () => {
  const sql = new SqlSession();
  await assert.rejects(
    sql.query(
      'SELECT a.payload FROM (VALUES (1, 20)) a(k, payload), ' +
        '(VALUES (1)) b(k)\n' +
        '    WHERE k = 1',
    ),
    /Ambiguous column/,
  );
});

test('correlated IN and NOT IN respect equality keys, residual filters, NULLs, and empty groups', async () => {
  const sql = new SqlSession();
  const { rows, columns } = await sql.query(
    'WITH choices(g, x, step) AS (\n' +
      "    VALUES ('a', 10, 1), ('a', NULL, 2), ('b', 7, 3)\n" +
      '  ) SELECT o.id,\n' +
      '      o.v IN (SELECT DISTINCT i.x FROM choices i WHERE ' +
      'i.g = o.g AND i.step < o.bound),\n' +
      '      o.v NOT IN (SELECT i.x FROM choices i WHERE i.g = ' +
      'o.g AND i.step < o.bound),\n' +
      '      EXISTS(SELECT 1 FROM choices i WHERE i.step < ' +
      'o.bound)\n' +
      "    FROM (VALUES (1, 'a', 10, 3), (2, 'a', 11, 3), (3, " +
      "'a', NULL, 1),\n" +
      "      (4, 'missing', NULL, 5), (5, 'b', 7, 5), (6, 'b', " +
      'NULL, 5)) o(id, g, v, bound)\n' +
      '    ORDER BY o.id',
  );
  assert.deepEqual(
    columns.map(({ type }) => type),
    ['integer', 'boolean', 'boolean', 'boolean'],
  );
  assert.deepEqual(rows, [
    [1, true, false, true],
    [2, null, null, true],
    [3, false, true, false],
    [4, false, true, true],
    [5, true, false, true],
    [6, null, null, true],
  ]);
  const counts = await sql.query(
    'SELECT o.k, 0 IN (SELECT count(*) FROM (VALUES (1)) i(k) ' +
      'WHERE i.k = o.k)\n' +
      '    FROM (VALUES (1), (2), (NULL)) o(k) ORDER BY o.k',
  );
  assert.deepEqual(counts.rows, [
    [null, true],
    [1, false],
    [2, true],
  ]);
});

test('coerces correlated key types in either direction and supports outer-only predicates', async () => {
  const sql = new SqlSession();
  const result = await sql.query(`
    WITH big_outer(id) AS (VALUES (CAST(1 AS BIGINT))),
      int_inner(id) AS (VALUES (1)),
      int_outer(id) AS (VALUES (1)),
      big_inner(id) AS (VALUES (CAST(1 AS BIGINT)))
    SELECT big_outer.id IN (
        SELECT int_inner.id FROM int_inner WHERE int_inner.id = big_outer.id
      ),
      int_outer.id IN (
        SELECT big_inner.id FROM big_inner WHERE big_inner.id = int_outer.id
      ),
      EXISTS (SELECT 1 FROM int_inner WHERE big_outer.id > 0)
    FROM big_outer CROSS JOIN int_outer`);
  assert.deepEqual(result.rows, [[true, true, true]]);
});

test('rejects unsupported correlated subquery clauses', async () => {
  const sql = new SqlSession();
  const source = `WITH a(k) AS (VALUES (1), (2)),
    b(k, v) AS (VALUES (1, 10), (2, 20))
    SELECT a.k, (SELECT SUM(b.v) OVER () FROM b WHERE b.k = a.k)
    FROM a ORDER BY a.k`;
  await assert.rejects(sql.query(source), {
    sqlCode: 'UNSUPPORTED_FEATURE',
    message: /window functions in correlated subqueries are unsupported/i,
  });
  await assert.rejects(sql.query(`WITH a(k) AS (VALUES (1), (2)),
    b(k) AS (VALUES (1), (2))
    SELECT a.k FROM a WHERE 1 IN (
      SELECT ROW_NUMBER() OVER (ORDER BY b.k) FROM b WHERE b.k = a.k
    )`), {
    sqlCode: 'UNSUPPORTED_FEATURE',
    message: /window functions in correlated subqueries are unsupported/i,
  });
  const clauseCases: readonly {
    readonly query: string;
    readonly code: 'UNSUPPORTED_FEATURE' | 'INVALID_ARGUMENT';
  }[] = [
    {
      query: `WITH a(k) AS (VALUES (1)), b(k) AS (VALUES (1))
        SELECT (SELECT DISTINCT b.k FROM b WHERE b.k = a.k) FROM a`,
      code: 'UNSUPPORTED_FEATURE',
    },
    {
      query: `WITH a(k) AS (VALUES (1)), b(k) AS (VALUES (1))
        SELECT EXISTS (SELECT 1 FROM b WHERE b.k > a.k HAVING count(*) > 0)
        FROM a`,
      code: 'UNSUPPORTED_FEATURE',
    },
    {
      query: `WITH a(k) AS (VALUES (1)), b(k, v) AS (VALUES (1, 10))
        SELECT (SELECT b.k, b.v FROM b WHERE b.k = a.k) FROM a`,
      code: 'INVALID_ARGUMENT',
    },
    {
      query: `WITH a(k) AS (VALUES (1)), b(k, v) AS (VALUES (1, 10))
        SELECT a.k IN (SELECT b.k, b.v FROM b WHERE b.k = a.k) FROM a`,
      code: 'INVALID_ARGUMENT',
    },
    {
      query: `WITH a(k) AS (VALUES (1)), b(k, v) AS (VALUES (1, 10))
        SELECT (SELECT sum(b.v) FROM b WHERE b.v > a.k) FROM a`,
      code: 'UNSUPPORTED_FEATURE',
    },
  ];
  for (const { query, code } of clauseCases) {
    await assert.rejects(sql.query(query), { sqlCode: code });
  }
});

test('evaluates correlated scalar and IN projections after filtering non-equality matches', async () => {
  const sql = new SqlSession();
  const query =
    'WITH values_to_scan AS (VALUES (0), (1), (2))\n' +
    '    SELECT o.lo, (SELECT 100 / i.x FROM values_to_scan ' +
    'i(x) WHERE i.x > o.lo AND i.x < o.hi),\n' +
    '      100 IN (SELECT 100 / i.x FROM values_to_scan i(x) ' +
    'WHERE i.x > o.lo AND i.x < o.hi)\n' +
    '    FROM (VALUES (0, 2), (2, 4)) o(lo, hi) ORDER BY o.lo';
  assert.deepEqual((await sql.query(query)).rows, [
    [0, 100, true],
    [2, null, false],
  ]);
  await assert.rejects(
    sql.query(query.replace('(0, 2)', '(0, 3)')),
    /Scalar subquery returned more than one row/,
  );
});

test('preserves declared decimal precision in correlated expressions', async () => {
  const sql = new SqlSession();
  const ordinary = await sql.query(`
    WITH
      o(k, x) AS (SELECT 2, CAST(1 AS DECIMAL(5,2))),
      i(k, x) AS (SELECT 1, CAST(3 AS DECIMAL(5,2)))
    SELECT o.x / i.x AS q
    FROM o CROSS JOIN i
    WHERE i.k < o.k
  `);
  const correlated = await sql.query(`
    WITH
      o(k, x) AS (SELECT 2, CAST(1 AS DECIMAL(5,2))),
      i(k, x) AS (SELECT 1, CAST(3 AS DECIMAL(5,2)))
    SELECT (
      SELECT o.x / i.x
      FROM i
      WHERE i.k < o.k
    ) AS q
    FROM o
  `);
  const exists = await sql.query(`
    WITH
      o(k, x) AS (SELECT 2, CAST(1 AS DECIMAL(5,2))),
      i(k, x) AS (SELECT 1, CAST(3 AS DECIMAL(5,2)))
    SELECT o.k
    FROM o
    WHERE EXISTS (
      SELECT 1
      FROM i
      WHERE i.k < o.k AND o.x / i.x > 0.3333332
    )
  `);

  assert.deepEqual(ordinary.rows, [[decimal('0.33333333')]]);
  assert.deepEqual(correlated.rows, ordinary.rows);
  assert.equal(ordinary.columns[0]?.icebergType, 'decimal(13,8)');
  assert.equal(correlated.columns[0]?.icebergType, 'decimal(13,8)');
  assert.deepEqual(exists.rows, [[2]]);
});

test('correlated scalar aggregates project the empty group only for absent keys', async () => {
  const { columns, rows } = await session().query(
    '\n' +
      '    SELECT b.k,\n' +
      '      (SELECT count(*) FROM r WHERE r.k = b.k),\n' +
      '      (SELECT coalesce(sum(x), 0) FROM r WHERE r.k = ' +
      'b.k),\n' +
      '      (SELECT sum(x) FROM r WHERE r.k = b.k),\n' +
      '      (SELECT CASE WHEN count(*) = 0 THEN 9 ELSE NULL END ' +
      'FROM r WHERE r.k = b.k)\n' +
      '    FROM b ORDER BY b.k\n' +
      '  ',
  );
  assert.deepEqual(
    columns.map(({ type }) => type),
    ['integer', 'bigint', 'bigint', 'bigint', 'integer'],
  );
  assert.deepEqual(rows, [
    [null, 0n, 0n, null, 9],
    [1, 2n, 12n, 12n, null],
    [2, 0n, 0n, null, 9],
  ]);
  const matched = await session().query(`
    SELECT (SELECT 10 / count(*) FROM r WHERE r.k = b.k) FROM b WHERE b.k = 1
  `);
  assert.deepEqual(matched.rows, [[5]]);
});

test('EXISTS over a correlated ungrouped aggregate retains every outer row', async () => {
  const { rows } = await session().query(`
    SELECT b.k FROM b
    WHERE EXISTS (SELECT count(*) FROM r WHERE r.k = b.k AND r.x > 10)
      AND EXISTS (SELECT count(*) FROM r WHERE r.k > b.k)
    ORDER BY b.k
  `);
  assert.deepEqual(rows, [[null], [1], [2]]);
});

test('explicit joins bind within each comma-separated FROM item', async () => {
  const db = session();
  for (const type of ['RIGHT', 'FULL']) {
    assert.deepEqual(
      (await db.query(`SELECT * FROM e, b ${type} JOIN r ON b.k = r.k`))
        .rows,
      [],
    );
  }
  const { rows } = await db.query(`
    SELECT a.k, b.k, r.k FROM (VALUES (10)) AS a(k), b RIGHT JOIN r ON b.k = r.k
    ORDER BY r.k, r.x
  `);
  assert.deepEqual(rows, [
    [10, 1, 1],
    [10, 1, 1],
    [10, null, 3],
  ]);
  await assert.rejects(
    db.query('SELECT * FROM e, b JOIN r ON e.k = r.k'),
    /Unknown column: e.k/,
  );

  const filtered =
    'SELECT b.k, r.x, d.k FROM b LEFT JOIN r ON b.k = r.k, ' +
    '(VALUES (1), (2)) d(k)\n' +
    '    WHERE b.k = d.k AND (r.x IS NULL OR r.x > 5) ORDER BY ' +
    'b.k';
  assert.deepEqual((await db.query(filtered)).rows, [
    [1, 7, 1],
    [2, null, 2],
  ]);
  const plan = JSON.stringify(await db.explain(filtered));
  assert.match(plan, /"operator":"HashJoin","detail":"INNER JOIN"/);
  assert.match(plan, /"operator":"HashJoin","detail":"LEFT JOIN"/);
});

test('SELECT * preserves duplicate names from a derived relation', async () => {
  const { columns, rows } = await new SqlSession().query(
    'SELECT * FROM (SELECT l.id AS id, r.id AS id ' +
      'FROM (VALUES (1)) l(id) JOIN (VALUES (2)) r(id) ON TRUE) d',
  );
  assert.deepEqual(columns.map(({ name }) => name), ['id', 'id']);
  assert.deepEqual(rows, [[1, 2]]);
  assert.deepEqual(
    (
      await new SqlSession().query(
        'SELECT DISTINCT * FROM (SELECT l.id AS id, r.id AS id ' +
          'FROM (VALUES (1)) l(id) JOIN (VALUES (2)) r(id) ON TRUE) d',
      )
    ).rows,
    [[1, 2]],
  );
});

test('projects nested join references from their root columns', async () => {
  const columns: readonly IcebergColumn[] = [
    { name: 'id', type: 'integer' },
    {
      name: 'addr',
      type: 'struct',
      icebergFieldType: {
        type: 'struct',
        fields: [{ name: 'city', type: 'string' }],
      },
    },
  ];
  const db = new SqlSession().register(
    'people',
    memorySource(columns, [
      [1, { kind: 'struct', fields: { city: 'City12' } }],
    ]),
  );
  const result = await db.query(
    'SELECT o.addr.city FROM people o JOIN (VALUES (1)) i(id) ' +
      'ON o.id = i.id',
  );
  assert.deepEqual(result.rows, [['City12']]);
});

test('named joins expose shared keys first and keep each qualified key through outer joins', async () => {
  const db = new SqlSession();
  const source = `WITH a(l, id) AS (VALUES ('L1', 1), ('L2', 2), ('LN', NULL)),
    b(r, id) AS (VALUES ('R2', CAST(2 AS BIGINT)), ('R3', 3), ('RN', NULL)),
    c(s, id) AS (VALUES ('C1', 1), ('C3', 3), ('C4', 4))`;
  const full = await db.query(
    `${source}` +
      ' SELECT *, a.id, b.id, c.id\n' +
      '    FROM a FULL JOIN b USING (id) NATURAL FULL JOIN c ' +
      'ORDER BY id NULLS FIRST, a.l NULLS FIRST',
  );
  assert.deepEqual(
    full.columns.map(({ name, type }) => [name, type]),
    [
      ['id', 'bigint'],
      ['l', 'string'],
      ['r', 'string'],
      ['s', 'string'],
      ['id', 'integer'],
      ['id', 'bigint'],
      ['id', 'integer'],
    ],
  );
  assert.deepEqual(full.rows, [
    [null, null, 'RN', null, null, null, null],
    [null, 'LN', null, null, null, null, null],
    [1n, 'L1', null, 'C1', 1, null, 1],
    [2n, 'L2', 'R2', null, 2, 2n, null],
    [3n, null, 'R3', 'C3', null, 3n, 3],
    [4n, null, null, 'C4', null, null, 4],
  ]);
  const right = await db.query(
    `${source}` +
      ' SELECT b.*, a.* FROM a NATURAL RIGHT JOIN b ORDER BY id ' +
      'NULLS FIRST',
  );
  assert.deepEqual(
    right.columns.map(({ name }) => name),
    ['id', 'r', 'id', 'l'],
  );
  assert.deepEqual(right.rows, [
    [null, 'RN', null, null],
    [2n, 'R2', 2, 'L2'],
    [3n, 'R3', null, null],
  ]);
  const inner = await db.query(
    `${source}` +
      ' SELECT id, count(*) FROM a INNER JOIN b USING (id) GROUP ' +
      'BY a.id',
  );
  assert.deepEqual(inner.rows, [[2, 1n]]);
});

test('join reordering preserves original ON-clause name bindings', async () => {
  const sql = new SqlSession();
  const valid = await sql.query(`
    SELECT a.i, b.k, c.i
    FROM (VALUES (1)) a(i)
    JOIN (VALUES (1)) b(k) ON i = b.k
    LEFT JOIN (VALUES (1)) c(i) ON a.i = c.i
  `);
  assert.deepEqual(valid.rows, [[1, 1, 1]]);

  await assert.rejects(sql.query(`
    SELECT a.i, b.i, c.k
    FROM (VALUES (1)) a(i)
    JOIN (VALUES (2)) b(i) ON 1 = 1
    LEFT JOIN (VALUES (1)) c(k) ON i = c.k
  `), { sqlCode: 'AMBIGUOUS_COLUMN' });
});

test('composite ON equalities retain a hash join', async () => {
  const db = new SqlSession()
    .register('left_rows', memorySource([
      { name: 'id', type: 'integer' },
      { name: 'day', type: 'integer' },
    ], [[1, 10], [2, 10]]))
    .register('right_rows', memorySource([
      { name: 'id', type: 'integer' },
      { name: 'day', type: 'integer' },
    ], [[1, 10], [1, 11], [2, 11]]));
  const query = `SELECT l.id FROM left_rows l JOIN right_rows r
    ON l.id = r.id AND l.day = r.day`;
  assert.deepEqual((await db.query(query)).rows, [[1]]);
  const plan = JSON.stringify(await db.explain(query));
  assert.match(plan, /"operator":"HashJoin"/);
  assert.doesNotMatch(plan, /NestedLoopJoin/);
});

test('named join keys bind against both schemas even for projections that omit them', async () => {
  const db = session();
  assert.deepEqual(
    (await db.query('SELECT count(*) FROM b NATURAL JOIN r')).rows,
    [[2n]],
  );
  assert.deepEqual(
    (await db.query('SELECT r.x FROM b JOIN r USING (k) ORDER BY r.x'))
      .rows,
    [[5], [7]],
  );
  assert.deepEqual(
    (await db.query('SELECT count(*) FROM b NATURAL JOIN d')).rows,
    [[3n]],
  );
  const natural =
    await db.query(`SELECT * FROM (VALUES (1, 2, 3)) l(z, k, a)
    NATURAL JOIN (VALUES (2, 1, 4)) r(k, z, b)`);
  assert.deepEqual(
    natural.columns.map(({ name }) => name),
    ['z', 'k', 'a', 'b'],
  );
  assert.deepEqual(natural.rows, [[1, 2, 3, 4]]);
  const correlated = await db.query(
    'SELECT o.v, EXISTS(SELECT 1 FROM b JOIN r USING (k) WHERE ' +
      'k = o.v)\n' +
      '    FROM (VALUES (1), (2)) o(v) ORDER BY o.v',
  );
  assert.deepEqual(correlated.rows, [
    [1, true],
    [2, false],
  ]);
  await assert.rejects(
    db.query('SELECT count(*) FROM b JOIN r USING (x)'),
    /Unknown column: x/,
  );
  await assert.rejects(
    db.query('SELECT count(*) FROM b JOIN r USING (k, k)'),
    /Duplicate column/,
  );
  await assert.rejects(
    db.query('SELECT count(*) FROM b JOIN s USING (k)'),
    /Values are not comparable/,
  );
});

test('keeps later named join keys through earlier ON joins', async () => {
  const db = new SqlSession()
    .register(
      'a',
      memorySource(
        [
          { name: 'id', type: 'integer' },
          { name: 'k', type: 'integer' },
        ],
        [[1, 10], [2, 20]],
      ),
    )
    .register(
      'b',
      memorySource([{ name: 'x', type: 'integer' }], [[1], [2]]),
    )
    .register(
      'c',
      memorySource([{ name: 'k', type: 'integer' }], [[10]]),
    );

  assert.deepEqual(
    (
      await db.query(
        'SELECT count(*) FROM a JOIN b ON a.id = b.x NATURAL JOIN c',
      )
    ).rows,
    [[1n]],
  );
  assert.deepEqual(
    (
      await db.query(
        'SELECT count(*) FROM a JOIN b ON a.id = b.x JOIN c USING (k)',
      )
    ).rows,
    [[1n]],
  );
});

test('plans nested derived join inputs once when resolving their schemas', async () => {
  const columns: readonly Column[] = [{ name: 'id', type: 'integer' }];
  const table = memorySource(columns, [[1]]);
  let plans = 0;
  const reads: (boolean | undefined)[] = [];
  const db = new SqlSession({ limits: { maxWorkingMemoryBytes: null } })
    .register('leaf', {
      ...table,
      get estimatedRows() {
        plans++;
        return 1;
      },
      async runColumnPartitions() {
        return undefined;
      },
      scan(request) {
        reads.push(request.collectPartitions);
        return table.scan(request);
      },
    })
    .register('rhs', { ...table, supportsPredicatePushdown: true });

  for (const join of [
    'JOIN rhs r USING (id)',
    'NATURAL JOIN rhs r',
    'JOIN rhs r ON l.id = r.id WHERE r.id > 0',
  ]) {
    let query = 'SELECT id FROM leaf';
    for (let depth = 0; depth < 10; depth++) {
      query = `SELECT l.id FROM (${query}) l ${join}`;
    }
    const count = `SELECT count(*) FROM (${query}) q`;
    plans = 0;
    reads.length = 0;
    await db.explain(count);
    assert.equal(plans, 1, join);
    assert.deepEqual(reads, []);
    assert.deepEqual((await db.query(count)).rows, [[1n]]);
    assert.deepEqual(reads, [true]);
  }
});

test('pushes required output slots through derived projections and aliases', async () => {
  const columns: readonly Column[] = [
    { name: 'id', type: 'integer' },
    { name: 'rank', type: 'integer' },
    { name: 'payload', type: 'string' },
  ];
  const table = memorySource(columns, [
    [1, 9, 'a'],
    [2, 7, 'b'],
    [3, 8, 'c'],
  ]);
  const reads: string[][] = [];
  const db = new SqlSession().register('events', {
    ...table,
    scan(request) {
      reads.push(request.columns.map(({ name }) => name));
      return table.scan(request);
    },
  });

  const query =
    'SELECT t.code, t.copy FROM\n' +
    '    (SELECT c, value, c FROM (SELECT id AS c, rank AS r, ' +
    'payload AS value FROM events WHERE rank >= 8) q\n' +
    '      LIMIT 1 OFFSET 1) t(code, unused, copy)';
  assert.deepEqual((await db.query(query)).rows, [[3, 3]]);
  assert.deepEqual(reads.splice(0), [['id', 'rank']]);
  assert.deepEqual((await db.explainAnalyze(query)).outputRows, 1n);
  assert.deepEqual(reads.splice(0), [['id', 'rank']]);

  assert.deepEqual(
    (
      await db.query(
        'SELECT count(*) FROM (SELECT id, rank, payload FROM events) t',
      )
    ).rows,
    [[3n]],
  );
  assert.deepEqual(reads.splice(0), [[]]);
  assert.deepEqual(
    (
      await db.query(
        'SELECT code FROM events t(code, score, label) WHERE score = 7',
      )
    ).rows,
    [[2]],
  );
  assert.deepEqual(reads.splice(0), [['id', 'rank']]);

  const named =
    'SELECT t.payload FROM (SELECT * FROM events) t JOIN ' +
    '(VALUES (2)) j(id) USING (id)';
  assert.deepEqual((await db.query(named)).rows, [['b']]);
  assert.deepEqual(reads.splice(0), [['id', 'payload']]);
});

test('keeps derived expressions and columns needed by sort and distinct', async () => {
  const db = new SqlSession().register(
    'events',
    memorySource(
      [
        { name: 'id', type: 'integer' },
        { name: 'rank', type: 'integer' },
      ],
      [
        [1, 9],
        [1, 7],
        [2, 8],
      ],
    ),
  );
  assert.deepEqual(
    (
      await db.query(
        'SELECT count(*) FROM (SELECT DISTINCT id, rank FROM events) t',
      )
    ).rows,
    [[3n]],
  );
  assert.deepEqual(
    (
      await db.query(
        'SELECT id FROM (SELECT id, rank FROM events ORDER BY rank LIMIT 1) t',
      )
    ).rows,
    [[1]],
  );
  await assert.rejects(
    db.query(
      'SELECT id FROM (SELECT id, 1 / (rank - 7) AS unused FROM events) t',
    ),
    /Division by zero/,
  );
});

test('shares derived inputs between subquery binding and execution planning', async () => {
  const columns: readonly Column[] = [{ name: 'id', type: 'integer' }];
  const table = memorySource(columns, [[1]]);
  const scans: (boolean | undefined)[] = [];
  let plans = 0;
  const db = new SqlSession({
    limits: { maxWorkingMemoryBytes: null },
  }).register('leaf', {
    ...table,
    get estimatedRows() {
      plans++;
      return 1;
    },
    async runColumnPartitions() {
      return undefined;
    },
    scan(request) {
      scans.push(request.collectPartitions);
      return table.scan(request);
    },
  });

  for (const where of ['', ' WHERE d.id > 0']) {
    let query = 'SELECT id FROM leaf';
    for (let depth = 0; depth < 10; depth++) {
      query = `SELECT (SELECT d.id FROM (${query}) d${where}) AS id`;
    }
    plans = 0;
    await db.explain(query);
    assert.equal(plans, 1);
    assert.deepEqual(scans, []);
    assert.deepEqual((await db.query(query)).rows, [[1]]);
    assert.deepEqual(scans.splice(0), [undefined]);
  }

  const member =
    'SELECT 1 IN (SELECT d.id FROM (SELECT id FROM leaf) d WHERE d.id > 0';
  assert.deepEqual((await db.query(`${member})`)).rows, [[true]]);
  assert.deepEqual(scans.splice(0), [true]);
  assert.deepEqual((await db.query(`${member} LIMIT 1)`)).rows, [[true]]);
  assert.deepEqual(scans.splice(0), [undefined]);

  const correlated =
    'SELECT o.id, (SELECT d.id FROM (SELECT id FROM leaf) d ' +
    'WHERE d.id = o.id)\n' +
    '    FROM (VALUES (1), (2)) o(id) ORDER BY o.id';
  plans = 0;
  assert.deepEqual((await db.query(correlated)).rows, [
    [1, 1],
    [2, null],
  ]);
  assert.equal(plans, 1);
  assert.deepEqual(scans, [true]);
});

test('binds nested fields on both sides of a correlated subquery', async () => {
  const columns: readonly IcebergColumn[] = [
    {
      name: 'payload',
      type: 'struct',
      icebergFieldType: {
        type: 'struct',
        fields: [{ name: 'id', type: 'int' }],
      },
    },
  ];
  const table = (ids: readonly (number | null)[]) =>
    memorySource(
      columns,
      ids.map((id) => [{ kind: 'struct', fields: { id } }]),
    );
  const db = new SqlSession()
    .register('items', table([1, 3, null]))
    .register('outer_items', table([1, 2, null]));

  const query =
    'SELECT o.payload.id,\n' +
    '      (SELECT t.payload.id FROM items t WHERE ' +
    't.payload.id = o.payload.id),\n' +
    '      (SELECT t.payload.id - o.payload.id FROM items t ' +
    'WHERE t.payload.id > o.payload.id)\n' +
    '    FROM outer_items o ORDER BY o.payload.id';
  assert.deepEqual((await db.query(query)).rows, [
    [null, null, null],
    [1, 1, 2],
    [2, null, 1],
  ]);
});

test('a local filter only exposes execution capabilities that respect the filter', async () => {
  const columns: readonly Column[] = [{ name: 'id', type: 'integer' }];
  const provider = {
    ...memorySource(columns, [[1], [2]]),
    supportsPredicatePushdown: true,
    exposesDecimalCoefficients: true,
    async countRows() {
      return 2n;
    },
    async runColumnPartitions() {
      return undefined;
    },
  };
  const { relation: scan, countRows } = lowerScan({
    provider,
    tableName: 'items',
    qualifier: 'items',
    columns,
    filter: { kind: 'none' },
  });
  const statement = parseSql('SELECT id FROM items WHERE id = 1');
  assert(statement.type === 'select' && statement.where);
  const filtered = localFilters(
    scan,
    [{ expression: statement.where }],
    [],
  );

  assert.equal(await countRows?.(), 2n);
  assert.equal('countRows' in filtered, false);
  assert(filtered.columnBatches);
  const ids: SqlValue[] = [];
  for await (const batch of filtered.columnBatches()) {
    for (let i = 0; i < batch.rowCount; i++) {
      const vector = batch.vectors[0];
      assert(vector);
      ids.push(vector.get(i));
    }
  }
  assert.deepEqual(ids, [1]);
  assert.equal(filtered.runColumnPartitions, undefined);
  assert.equal(filtered.supportsRuntimeFilter, true);
  assert.deepEqual(await Array.fromAsync(filtered.rows()), [[1]]);
  assert(filtered.batches);
  const rows: SqlRow[] = [];
  for await (const batch of filtered.batches()) {
    for await (const row of batch) {
      rows.push(row);
    }
  }
  assert.deepEqual(rows, [[1]]);
});

test('delegates selective scans and counts with a sub-million row estimate', async () => {
  const fields: readonly IcebergField[] = [
    { name: 'id', type: 'int', distinctValues: 100 },
  ];
  async function* batches() {
    yield { rowCount: 2, columns: { id: [1, 1] } };
  }
  for (const useWorkers of [true, false]) {
    const operations: unknown[] = [];
    let serialScans = 0;
    let serialCounts = 0;
    const db = new SqlSession({
      limits: { maxWorkingMemoryBytes: null },
    }).register('items', icebergSource({
      schema: { fields },
      exactColumnPredicates: true,
      async *scanColumns() {
        serialScans++;
        yield* batches();
      },
      async countRows() {
        serialCounts++;
        return 2n;
      },
      async runLocalColumnPartitions<T>(
        _options: IcebergScanOptions,
        program: URL,
        input: unknown,
      ): Promise<readonly T[] | undefined> {
        operations.push(input);
        if (useWorkers) {
          const run = await loadPartitionProgram<T>(program);
          return [await run(batches(), input)];
        }
      },
    }, { estimatedRows: 500_000 }));

    const rows = await db.query(
      'SELECT id FROM items WHERE id = 1 ORDER BY id',
    );
    const count = await db.query(
      'SELECT count(*) FROM items WHERE id > 0 AND id < 2',
    );
    assert.deepEqual(rows.rows, [[1], [1]]);
    assert.deepEqual(count.rows, [[2n]]);
    assert.deepEqual(operations, [undefined, 'count']);
    assert.equal(serialScans, useWorkers ? 0 : 1);
    assert.equal(serialCounts, useWorkers ? 0 : 1);
  }
});

test('normalizes negative zero for UNION DISTINCT', async () => {
  const { rows } = await new SqlSession().query('SELECT -0D UNION SELECT 0D');
  assert.deepEqual(rows, [[0]]);
});

test('joins a column scan against a small index with mixed key expressions', async () => {
  const id: Column = { name: 'id', type: 'integer' };
  const big = memorySource([id, { name: 'a', type: 'integer' }], [
    [1, 10], [1, 12], [2, 20], [3, 30],
  ]);
  const small = memorySource([id, { name: 'b', type: 'integer' }], [
    [1, 11], [2, 99],
  ]);
  const db = new SqlSession()
    .register('big_table', { ...big, estimatedRows: 100_000 })
    .register('small_table', small);

  assert.deepEqual((await db.query(
    'SELECT big.id, big.a FROM big_table big JOIN small_table small ' +
      'ON big.id = small.id AND big.a + 1 = small.b',
  )).rows, [[1, 10]]);
  assert.deepEqual((await db.query(
    'SELECT big_table.id FROM big_table LEFT SEMI JOIN small_table ' +
      'ON big_table.id = small_table.id ORDER BY big_table.id',
  )).rows, [[1], [1], [2]]);
  assert.deepEqual((await db.query(
    'SELECT big_table.id FROM big_table LEFT ANTI JOIN small_table ' +
      'ON big_table.id = small_table.id',
  )).rows, [[3]]);
});

test('sizes runtime join filters for narrow scans below one million distinct keys', () => {
  const columns: readonly Column[] = [
    { name: 'id', type: 'integer', distinctValues: 900_000 },
    { name: 'a', type: 'integer' },
    { name: 'b', type: 'integer' },
  ];
  const { relation: scan } = lowerScan({
    provider: memorySource(columns, []),
    tableName: 'items',
    qualifier: 'items',
    columns,
    filter: { kind: 'none' },
  });
  assert(scan.projectSlots);
  assert.equal(filterKeyLimit(scan.projectSlots([0, 1]), 0), 300_000);
  assert.equal(filterKeyLimit(scan, 0), 150_000);
});

test('estimates emitted scan rows for enforced point predicates', () => {
  const columns: readonly Column[] = [
    { name: 'id', type: 'integer', distinctValues: 1_000 },
  ];
  const keys = {
    op: 'in',
    column: ['id'],
    values: [1, 1, 2],
  } satisfies ScanPredicate;
  const estimate = (
    estimatedRows: number,
    filter: Parameters<typeof lowerScan>[0]['filter'],
    exactColumnPredicates = true,
  ) =>
    lowerScan({
      provider: {
        ...memorySource(columns, []),
        estimatedRows,
        exactColumnPredicates,
      },
      tableName: 'items',
      qualifier: 'items',
      columns: [],
      filter,
    }).relation.estimatedRows;

  assert.equal(estimate(2_000, { kind: 'exact', predicate: keys }), 4);
  assert.equal(
    estimate(2_000, { kind: 'exact', predicate: keys }, false),
    2_000,
  );
  assert.equal(
    estimate(2_000, { kind: 'partial', predicate: keys, enforced: [keys] }),
    4,
  );
  assert.equal(
    estimate(2_000, { kind: 'partial', predicate: keys }),
    2_000,
  );
  assert.equal(
    estimate(0, { kind: 'partial', predicate: keys, enforced: [keys] }),
    0,
  );
  const overlaps = {
    op: 'in',
    column: ['id'],
    values: [2, 3],
  } satisfies ScanPredicate;
  assert.equal(
    estimate(2_000, {
      kind: 'exact',
      predicate: { op: 'or', predicates: [keys, overlaps] },
    }),
    6,
  );
  const conjunction: ScanPredicate = {
    op: 'and',
    predicates: [keys, overlaps],
  };
  assert.equal(
    estimate(2_000, { kind: 'exact', predicate: conjunction }),
    2,
  );
  assert.equal(
    estimate(2_000, {
      kind: 'partial',
      predicate: conjunction,
      enforced: [keys, overlaps],
    }),
    2,
  );

  const scanColumns: readonly Column[] = [
    { name: 'id', type: 'integer', distinctValues: 4 },
    { name: 'other', type: 'integer', distinctValues: 4 },
  ];
  const first = { op: 'eq', column: ['id'], value: 1 } satisfies ScanPredicate;
  const second = { op: 'eq', column: ['id'], value: 2 } satisfies ScanPredicate;
  assert.equal(estimateScanFilterRows(8, scanColumns, [
    { op: 'or', predicates: [first, second] },
  ]), 4);
  assert.equal(estimateScanFilterRows(8, scanColumns, [
    { op: 'and', predicates: [first, second] },
  ]), 0);
  assert.equal(estimateScanFilterRows(8, scanColumns, [
    { op: 'or', predicates: [
      first,
      { op: 'eq', column: ['other'], value: 2 },
    ] },
  ]), 8);
  assert.equal(estimateScanFilterRows(8, scanColumns, [
    { op: 'runtime', evaluate: () => true },
  ], true), 2);
  assert.equal(estimateScanFilterRows(8, scanColumns, [
    { op: 'runtime', evaluate: () => true },
  ]), 8);
  assert.equal(estimateScanFilterRows(8, scanColumns, [
    {
      op: 'and',
      predicates: [
        { op: 'runtime', evaluate: () => true },
        first,
      ],
    },
  ], true), 2);
  assert.equal(estimateScanFilterRows(8, scanColumns, [
    { op: 'in', column: ['id'], values: [] },
  ]), 0);
  assert.equal(estimateScanFilterRows(8, scanColumns, [
    { op: 'is-null', column: ['id'] },
  ], true), 2);
  assert.equal(estimateScanFilterRows(8, scanColumns, [
    { op: 'eq', column: ['nested', 'id'], value: 1 },
  ], true), 2);
  assert.equal(estimateScanFilterRows(8, scanColumns, [
    { op: 'eq', column: ['missing'], value: 1 },
  ], true), 2);
  assert.equal(estimateScanFilterRows(undefined, scanColumns, [first]),
    undefined);
  assert.equal(estimateScanFilterRows(0, scanColumns, [first]), 0);
});

test('combines SQL point filters on the same input column', async () => {
  const columns: readonly Column[] = [
    { name: 'id', type: 'integer', distinctValues: 4 },
  ];
  const provider = memorySource(columns, [
    [1],
    [2],
    [3],
    [4],
    [1],
    [2],
    [3],
    [4],
  ]);
  const { relation } = lowerScan({
    provider,
    tableName: 'items',
    qualifier: 'i',
    columns,
    filter: { kind: 'none' },
  });
  const conditions = (filters: readonly string[]) =>
    filters.map((filter) => {
      const statement = parseSql(
        `SELECT i.id FROM items i WHERE ${filter}`,
      );
      assert(statement.type === 'select' && statement.where);
      return { expression: statement.where };
    });
  const overlapping = localFilters(
    relation,
    conditions(['id IN (1, 2, NULL)', 'i.id = 2.0 OR i.id = 3']),
    [],
  );
  assert.equal(overlapping.estimatedRows, 2);
  assert.deepEqual(await Array.fromAsync(overlapping.rows()), [[2], [2]]);
  const disjoint = localFilters(
    relation,
    conditions(['id = 1', 'i.id = 2']),
    [],
  );
  assert.equal(disjoint.estimatedRows, 0);
  assert.deepEqual(await Array.fromAsync(disjoint.rows()), []);

  const estimate = (
    filters: readonly string[],
    estimateColumns: readonly Column[] = [
      { name: 'id', type: 'integer', distinctValues: 4 },
      { name: 'other', type: 'integer', distinctValues: 4 },
    ],
    useHeuristics = true,
    parameters: SqlRow = [],
  ) => estimateSqlFilterRows(
    100,
    estimateColumns,
    conditions(filters).map(({ expression }) => expression),
    parameters,
    useHeuristics,
  );
  assert.equal(estimate(['id = 1 OR id = 2']), 50);
  assert.equal(estimate(['id = 1 AND id = 2']), 0);
  assert.equal(estimate(['1 = id']), 25);
  assert.equal(estimate(['id IN (1, 2, NULL)']), 50);
  assert.equal(estimate(['id = $1'], undefined, true, [2]), 25);
  assert.equal(estimate(["id = 'two'" ]), 25);
  assert.equal(estimate(["other LIKE 'ab%'" ]), 10);
  assert.equal(estimate(['id = 1 OR other = 2']), 25);
  assert.equal(estimate(['id = 1'], [
    { name: 'id', type: 'integer' },
  ]), 25);
  assert.equal(estimate(['id = 1'], [
    { name: 'id', type: 'integer' },
  ], false), 100);
  assert.equal(estimate(['id = 1'], undefined, false), 25);
  assert.equal(estimate(["label = 'active'"], [
    { name: 'label', type: 'string', distinctValues: 4 },
  ]), 25);
  assert.equal(estimate(['active = TRUE'], [
    { name: 'active', type: 'boolean', distinctValues: 4 },
  ]), 25);
  assert.equal(estimate(['amount = 1.25'], [
    { name: 'amount', type: 'decimal', distinctValues: 4 },
  ]), 25);
  assert.equal(estimate(['label = 1'], [
    { name: 'label', type: 'string', distinctValues: 4 },
  ]), 25);
  assert.equal(estimate(['id IN (1, 2, 3, 4, 5)']), 100);
  assert.equal(estimate(['id > 1'], undefined, false), 100);
  assert.equal(estimate(['TRUE']), 25);
  const point = conditions(['id = 1'])[0]?.expression;
  assert(point);
  assert.equal(
    estimateSqlFilterRows(0, [
      { name: 'id', type: 'integer', distinctValues: 4 },
    ], [point], [], true),
    0,
  );
  assert.equal(
    estimateSqlFilterRows(100, [
      { name: 'id', type: 'integer', distinctValues: 4 },
    ], [], [], true),
    100,
  );
  assert.equal(
    estimateSqlFilterRows(1, [
      { name: 'name', type: 'string', distinctValues: 4 },
    ], conditions(["name LIKE 'a%'"]).map(({ expression }) => expression), [],
      true),
    1,
  );
});

test('uses an exact count on a pruning-only provider and scans to apply a residual filter', async () => {
  const columns: readonly Column[] = [{ name: 'id', type: 'integer' }];
  const table = memorySource(columns, [[1], [2], [3]]);
  const reads: (ScanPredicate | undefined)[] = [];
  const counts: (ScanPredicate | undefined)[] = [];
  const db = new SqlSession().register('items', {
    ...table,
    supportsPredicatePushdown: true,
    scan(request) {
      reads.push(request.where);
      return table.scan(request);
    },
    async countRows({ where }: CountRequest) {
      counts.push(where);
      return 2n;
    },
  });
  const exact = 'SELECT count(*) FROM items WHERE id > 1';
  const partial = `${exact} AND id % 2 = 0`;
  const pushed = { op: 'gt', column: ['id'], value: 1 };
  assert.equal((await db.explain(exact)).operator, 'CountRows');
  assert.deepEqual((await db.query(exact)).rows, [[2n]]);
  assert.deepEqual(reads, []);
  assert.deepEqual((await db.query(partial)).rows, [[1n]]);
  assert.deepEqual(reads, [pushed]);
  assert.deepEqual(counts, [pushed]);
});

test('uses snapshot summary row estimates for the selected Iceberg version', async () => {
  const fields: readonly IcebergField[] = [
    { id: 1, name: 'id', type: 'long' },
  ];
  const old = 9007199254740993n;
  const head = 9007199254740995n;
  const fork = 9007199254740997n;
  const metadata: IcebergSnapshotMetadata = {
    'current-snapshot-id': head,
    snapshots: [
      { 'snapshot-id': old, summary: { 'total-records': '12' } },
      {
        'snapshot-id': head,
        summary: { 'total-records': '70', 'total-equality-deletes': '3' },
      },
      { 'snapshot-id': fork, summary: { 'total-records': '8' } },
    ],
    refs: {
      older: { type: 'tag', 'snapshot-id': old },
      fork: { type: 'branch', 'snapshot-id': fork },
    },
    'snapshot-log': [
      { 'snapshot-id': old, 'timestamp-ms': 1000 },
      { 'snapshot-id': head, 'timestamp-ms': 2000 },
    ],
  };
  const table = {
    metadata,
    scanColumns() {
      assert.fail('Summary estimates require no scan');
    },
    async countRows() {
      return 65n;
    },
  };
  const provider = icebergSource(table, { fields });
  assert.equal(provider.estimatedRows, 70);
  assert(provider.atSnapshot);
  assert.equal(provider.atSnapshot({ snapshotId: old }).estimatedRows, 12);
  assert.equal(provider.atSnapshot({ ref: 'older' }).estimatedRows, 12);
  assert.equal(provider.atSnapshot({ ref: 'fork' }).estimatedRows, 8);
  assert.equal(provider.atSnapshot({ ref: 'main' }).estimatedRows, 70);
  assert.equal(
    provider.atSnapshot({ asOf: new Date(1500) }).estimatedRows,
    12,
  );
  assert.equal(
    icebergSource(table, { fields, estimatedRows: 66 }).estimatedRows,
    66,
  );
  assert.equal(
    icebergSource(
      { ...table, metadata: { 'current-snapshot-id': -1 } },
      { fields },
    ).estimatedRows,
    0,
  );
  assert.equal(
    icebergSource(
      {
        ...table,
        metadata: {
          ...metadata,
          snapshots: [
            {
              'snapshot-id': head,
              summary: { 'total-records': '9007199254740993' },
            },
          ],
        },
      },
      { fields },
    ).estimatedRows,
    undefined,
  );
  assert.deepEqual(
    (
      await new SqlSession()
        .register('items', provider)
        .query('SELECT count(*) FROM items')
    ).rows,
    [[65n]],
  );
});

test('uses the last snapshot-log entry for schema and estimates when timestamps tie', () => {
  const fields: readonly IcebergField[] = [
    { id: 1, name: 'id', type: 'long' },
  ];
  const first = 1n;
  const tied = 2n;
  const later = 3n;
  const table = {
    schema: { fields },
    metadata: {
      'current-snapshot-id': later,
      'current-schema-id': 1,
      schemas: [
        { 'schema-id': 1, fields },
        { 'schema-id': 2, fields: [{ id: 1, name: 'old_id', type: 'int' }] },
        { 'schema-id': 3, fields: [{ id: 1, name: 'tied_id', type: 'long' }] },
      ],
      snapshots: [
        {
          'snapshot-id': first, 'schema-id': 2,
          summary: { 'total-records': '12' },
        },
        {
          'snapshot-id': tied, 'schema-id': 3,
          summary: { 'total-records': '70' },
        },
        { 'snapshot-id': later, summary: { 'total-records': '90' } },
      ],
      'snapshot-log': [
        { 'snapshot-id': first, 'timestamp-ms': 1000 },
        { 'snapshot-id': tied, 'timestamp-ms': 1000 },
        { 'snapshot-id': later, 'timestamp-ms': 2000 },
      ],
    } satisfies IcebergSnapshotMetadata,
    scanColumns() {
      assert.fail('Snapshot summary estimates require no scan');
    },
  };
  const provider = icebergSource(table, { fields });
  assert(provider.atSnapshot);
  assert.equal(
    icebergSource(table, { asOf: new Date(1000) }).columns[0]?.name,
    'tied_id');
  assert.equal(
    provider.atSnapshot({ asOf: new Date(1000) }).estimatedRows,
    70,
  );
  assert.equal(
    provider.atSnapshot({ asOf: new Date(1500) }).estimatedRows,
    70,
  );
  assert.equal(
    provider.atSnapshot({ asOf: new Date(2000) }).estimatedRows,
    90,
  );
  assert.throws(
    () => icebergSource(table, { fields, asOf: new Date(999) }),
    { sqlCode: 'SNAPSHOT_NOT_FOUND' },
  );
});

test('IN and hash joins validate types with the same rules as equality', async () => {
  const db = session();
  for (const sql of [
    'SELECT day IN (19980101) FROM d',
    'SELECT day NOT IN (SELECT k FROM b) FROM d',
    'SELECT * FROM e JOIN d ON e.k = d.day',
    'SELECT * FROM e, d WHERE e.k = d.day',
    'SELECT (SELECT count(*) FROM d WHERE d.day = b.k) FROM b',
  ]) {
    await assert.rejects(db.query(sql), /Values are not comparable/, sql);
  }
  assert.deepEqual(
    (await db.query("SELECT day IN (DATE '1998-01-01', NULL) FROM d")).rows,
    [[true]],
  );
  const numeric = await db.query(
    '\n' +
      '    SELECT a.v = b.v, a.v IN (SELECT b.v FROM (VALUES ' +
      '(1000000000000000128)) AS b(v))\n' +
      '    FROM (VALUES (CAST(1000000000000000100 AS DOUBLE))) ' +
      'AS a(v)\n' +
      '    JOIN (VALUES (1000000000000000128)) AS b(v) ON a.v = ' +
      'b.v\n' +
      '  ',
  );
  assert.deepEqual(numeric.rows, [[true, true]]);
});

test('applies Spark date coercion consistently to filters, membership and joins', async () => {
  const db = new SqlSession();
  const comparisons = await db.query(`SELECT DATE '2024-02-01' = '2024-2-1',
    DATE '2024-02-01' = '2024-02-01 12:00:00', DATE '2024-02-01' = '2024-02',
    DATE '2024-02-01' IN ('2024-2-1',NULL), '2024-2-1' IN (DATE '2024-02-01'),
    DATE '2024-02-01' BETWEEN '2024-2-1' AND '2024-2-2',
    DATE '2024-02-01' IS NOT DISTINCT FROM '2024-2-1',
    DATE '2024-02-01' NOT IN ('2024-2-2',NULL)`);
  assert.deepEqual(comparisons.rows, [
    [true, true, true, true, true, true, true, null],
  ]);
  const typed = await db.query(
    "WITH d(day) AS (VALUES (DATE '2024-02-01'), (DATE " +
      "'2024-02-02')),\n" +
      "    s(day) AS (VALUES ('2024-2-1'), ('2024-02-01'), " +
      '(NULL))\n' +
      '    SELECT d.day, d.day IN (SELECT day FROM s), (SELECT ' +
      'count(*) FROM s WHERE s.day = d.day)\n' +
      '    FROM d ORDER BY d.day',
  );
  assert.deepEqual(typed.rows, [
    [date('2024-02-01'), true, 2n],
    [date('2024-02-02'), null, 0n],
  ]);
  const joined = await db.query(
    'SELECT day, l.day, r.day FROM (VALUES (DATE ' +
      "'2024-02-01')) l(day)\n" +
      "    FULL JOIN (VALUES ('2024-2-1'),('2024-2-2')) r(day) " +
      'USING (day) ORDER BY day',
  );
  assert.deepEqual(joined.rows, [
    [date('2024-02-01'), date('2024-02-01'), '2024-2-1'],
    [date('2024-02-02'), null, '2024-2-2'],
  ]);
  await assert.rejects(
    db.query("SELECT DATE '2024-02-01' = 'invalid'"),
    /Invalid date/,
  );
  await assert.rejects(
    db.query("SELECT CAST('2024-2-30' AS DATE)"),
    /Invalid date/,
  );
  await assert.rejects(
    db.query('SELECT CAST(2024 AS DATE)'),
    /Cannot cast integer to date/,
  );
});

test('division and remainder report a SQL error for a zero divisor', async () => {
  const db = session();
  for (const expression of [
    '1/0',
    '0/0',
    '5.0 % 0',
    '9007199254740993 % 0',
    'CAST(5 AS DOUBLE) % -0',
  ]) {
    await assert.rejects(db.query(`SELECT ${expression}`), {
      sqlCode: 'DIVISION_BY_ZERO',
      message: 'Division by zero',
    });
  }
  assert.deepEqual((await db.query('SELECT NULL/0, 1%NULL, 3/2')).rows, [
    [null, null, 1.5],
  ]);
});

test('numeric expressions produce a consistent representation for their SQL type', async () => {
  const db = session();
  const choices = await db.query(`
    SELECT CASE WHEN k = 1 THEN k ELSE 9007199254740993 END AS n,
      coalesce(k, 9007199254740993)
    FROM b ORDER BY k
  `);
  assert.deepEqual(
    choices.columns.map(({ type }) => type),
    ['bigint', 'bigint'],
  );
  assert.deepEqual(choices.rows, [
    [9007199254740993n, 9007199254740993n],
    [1n, 1n],
    [9007199254740993n, 2n],
  ]);
  const doubles = await db.query(
    'SELECT v + CAST(2 AS BIGINT), v + 2.0, v % 2.0 FROM f ORDER BY v',
  );
  assert.deepEqual(
    doubles.columns.map(({ type }) => type),
    ['double', 'double', 'double'],
  );
  assert.deepEqual(doubles.rows, [
    [3, 3, 1],
    [3.5, 3.5, 1.5],
  ]);
  assert.deepEqual((await db.query('SELECT 9007199254740991 + 1')).rows, [
    [9007199254740992n],
  ]);
  await assert.rejects(
    db.query('SELECT 9223372036854775807 + 1'),
    /signed 64-bit range/,
  );
  const { rows } = await db.query(`
    SELECT sum(v), avg(v) FROM (VALUES (9007199254740991), (2)) AS t(v)
  `);
  assert.deepEqual(rows, [
    [9007199254740993n, Number(9007199254740993n) / 2],
  ]);
});

test('grouped expressions validate outer columns and bind HAVING subquery operands after aggregation', async () => {
  const db = session();
  for (const sql of [
    'SELECT (SELECT count(*) FROM r WHERE r.k = b.k) FROM b GROUP BY 1+1',
    'SELECT count(*) FROM b HAVING EXISTS (SELECT * FROM r WHERE r.k = b.k)',
  ]) {
    await assert.rejects(
      db.query(sql),
      /Column k must appear in GROUP BY/,
      sql,
    );
  }
  await assert.rejects(
    db.query(
      '\n' +
        '    SELECT count(*) FROM r AS outer_row GROUP BY ' +
        'outer_row.k\n' +
        '    HAVING EXISTS (SELECT * FROM r WHERE r.k = ' +
        'outer_row.k AND r.x > outer_row.x)\n' +
        '  ',
    ),
    /Column x must appear in GROUP BY/,
  );
  const { rows } = await db.query(
    '\n' +
      '    SELECT r.k, (SELECT count(*) FROM b WHERE b.k = r.k) ' +
      'FROM r\n' +
      '    GROUP BY k HAVING count(*) IN (SELECT k FROM b WHERE ' +
      'k IS NOT NULL) ORDER BY r.k\n' +
      '  ',
  );
  assert.deepEqual(rows, [
    [1, 1n],
    [3, 0n],
  ]);
});

test('binds correlated HAVING equality on a grouped key', async () => {
  const db = session();
  const { rows } = await db.query(`
    SELECT o.k,
      (SELECT COUNT(*) FROM r GROUP BY r.k HAVING r.k = o.k)
    FROM (VALUES (1), (3)) o(k) ORDER BY o.k
  `);
  assert.deepEqual(rows, [[1, 2n], [3, 1n]]);
});

test('HAVING keeps aggregate inputs separate from output aliases', async () => {
  const db = session();
  assert.deepEqual(
    (await db.query(
      'SELECT SUM(x) AS x FROM r HAVING SUM(x) > 0',
    )).rows,
    [[17n]],
  );
  assert.deepEqual(
    (await db.query('SELECT SUM(x) AS x FROM r HAVING x > 0')).rows,
    [[17n]],
  );
});

test('GROUP BY prefers input names and DISTINCT requires selected sort expressions', async () => {
  const db = session();
  assert.deepEqual(
    (await db.query('SELECT sum(x) AS k FROM r GROUP BY k ORDER BY k'))
      .rows,
    [[5n], [12n]],
  );
  assert.deepEqual(
    (
      await db.query(
        'SELECT x AS amount, count(*) FROM r GROUP BY amount ORDER BY amount',
      )
    ).rows,
    [
      [5, 2n],
      [7, 1n],
    ],
  );
  assert.deepEqual(
    (await db.query('SELECT DISTINCT r.k + r.x FROM r ORDER BY k + x'))
      .rows,
    [[6], [8]],
  );
  await assert.rejects(
    db.query('SELECT DISTINCT k FROM r ORDER BY x'),
    /ORDER BY expressions must appear/,
  );
});

test('numeric casts truncate toward zero and enforce signed target ranges', async () => {
  const db = session();
  const { columns, rows } = await db.query(`
    SELECT CAST(12.00 AS BIGINT), CAST(1.6 AS INTEGER), CAST(-2.5 AS INTEGER),
      CAST(' +2147483647 ' AS INTEGER), CAST('-9223372036854775808' AS BIGINT),
      CAST(2.5 AS DOUBLE), CAST(CAST(2.5 AS DOUBLE) AS INTEGER)
  `);
  assert.deepEqual(
    columns.map(({ type }) => type),
    [
      'bigint',
      'integer',
      'integer',
      'integer',
      'bigint',
      'double',
      'integer',
    ],
  );
  assert.deepEqual(rows, [
    [12n, 1, -2, 2147483647, -9223372036854775808n, 2.5, 2],
  ]);
  for (const text of ['', ' ', '0x1F']) {
    await assert.rejects(
      db.query(`SELECT CAST('${text}' AS INTEGER)`),
      /Invalid integer/,
    );
  }
  assert.deepEqual(
    (await db.query('SELECT CAST(2147483647.5 AS INTEGER)')).rows,
    [[2147483647]],
  );
  await assert.rejects(
    db.query('SELECT CAST(-2147483649 AS INTEGER)'),
    /32-bit range/,
  );
  await assert.rejects(
    db.query('SELECT CAST(9223372036854775808 AS BIGINT)'),
    /64-bit range/,
  );
});

test('VALUES combines every row and promotes numeric values to the resolved type', async () => {
  const db = session();
  const { columns, rows } = await db.query(
    'VALUES (NULL, 1, 1, 1), (2, 9007199254740993, 2.00, CAST(2 AS DOUBLE))',
  );
  assert.deepEqual(
    columns.map(({ type }) => type),
    ['integer', 'bigint', 'decimal', 'double'],
  );
  assert.deepEqual(rows, [
    [null, 1n, decimal('1.00'), 1],
    [2, 9007199254740993n, decimal('2.00'), 2],
  ]);
  await assert.rejects(
    db.query("VALUES (1), ('1')"),
    /Cannot combine SQL types/,
  );
});

test('Iceberg integer fields truncate numeric inputs and retain range checks', async () => {
  const written: IcebergRow[] = [];
  const table: IcebergAppendTable = {
    async *scanColumns() {},
    async append(rows) {
      const incoming: IcebergRow[] = [];
      for await (const row of rows) {
        incoming.push(row);
      }
      written.push(...incoming);
      return this;
    },
  };
  const db = session().register(
    'out',
    writableIcebergSource(table, { fields: [
      { name: 'i', type: 'int' },
      { name: 'l', type: 'long' },
    ] }),
  );
  await db.execute('INSERT INTO out VALUES (4.00, 9223372036854775807.00)');
  await db.execute('INSERT INTO out VALUES (4.01, -4.99)');
  await assert.rejects(
    db.execute("INSERT INTO out VALUES ('4', 4.00)"),
    /Expected an Iceberg int numeric value/,
  );
  await assert.rejects(
    db.execute('INSERT INTO out VALUES (2147483648.00, 4.00)'),
    /32-bit range/,
  );
  await assert.rejects(
    db.execute('INSERT INTO out VALUES (4.00, 9223372036854775808.00)'),
    /64-bit range/,
  );
  assert.deepEqual(written, [
    { i: 4, l: 9223372036854775807n },
    { i: 4, l: -4n },
  ]);
});

test('rejects non-boolean predicates before reading rows', async () => {
  const sql = session();
  for (const statement of [
    'SELECT k FROM e WHERE k',
    'SELECT k FROM b WHERE false AND k',
    'SELECT k FROM b WHERE NOT k',
    'SELECT k FROM e WHERE k IS TRUE',
    'SELECT COUNT(*) FROM e HAVING 1',
    'SELECT b.k FROM b JOIN e ON b.k',
    'SELECT CASE WHEN 1 THEN 2 END FROM e',
  ]) {
    await assert.rejects(sql.explain(statement), /Expected a boolean/);
    await assert.rejects(sql.query(statement), /Expected a boolean/);
  }
  const { rows } = await sql.query(
    "SELECT true AND 'true', 1 WHERE NULL OR true",
  );
  assert.deepEqual(rows, [[true, 1]]);
});

test('correlated HAVING distinguishes rejected groups from empty input', async () => {
  const sql = new SqlSession();
  const inner = 'FROM VALUES (1), (1), (3), (NULL) AS i(k) WHERE i.k = o.k';
  const empty = `${inner} HAVING COUNT(*) = 0`;
  const { rows } = await sql.query(`
    SELECT o.id,
      (SELECT COUNT(*) ${empty}),
      EXISTS (SELECT 1 ${empty}),
      0 IN (SELECT COUNT(*) ${empty}),
      NULL NOT IN (SELECT COUNT(*) ${empty}),
      (SELECT 10 / (COUNT(*) - 1) ${inner} HAVING COUNT(*) <> 1),
      (SELECT COUNT(*) ${inner} HAVING SUM(i.k) > 0)
    FROM VALUES (1, 1), (2, 2), (3, NULL), (4, 3) AS o(id, k)
    ORDER BY o.id
  `);
  assert.deepEqual(rows, [
    [1, null, false, false, true, 10, 2n],
    [2, 0n, true, true, null, -10, null],
    [3, 0n, true, true, null, -10, null],
    [4, null, false, false, true, null, 1n],
  ]);
  await assert.rejects(
    sql.explain(`SELECT (SELECT COUNT(*) ${inner} HAVING 1)
      FROM VALUES (1) AS o(k)`),
    { sqlCode: 'INVALID_ARGUMENT', message: /boolean expression/ },
  );
  await assert.rejects(
    sql.explain(`SELECT EXISTS (SELECT i.k ${empty})
      FROM VALUES (1) AS o(k)`),
    /must appear in GROUP BY or be aggregated/,
  );
});

test('EXISTS evaluates row presence without evaluating selected values', async () => {
  const db = new SqlSession().register('items', memorySource(
    [{ name: 'n', type: 'integer' }], [[1], [2]],
  ));
  const { rows } = await db.query(
    'SELECT EXISTS (SELECT 1 / 0 FROM items ORDER BY 1), ' +
    'EXISTS (SELECT 1 / 0 FROM items LIMIT 0), ' +
    'EXISTS (SELECT SUM(1 / 0) FROM items WHERE FALSE), ' +
    'EXISTS (SELECT n AS k FROM items GROUP BY k OFFSET 1), ' +
    'EXISTS (SELECT n FROM items GROUP BY 1 OFFSET 1)',
  );
  assert.deepEqual(rows, [[true, false, true, true, true]]);
  await assert.rejects(db.query(
    'SELECT EXISTS (SELECT missing FROM items)',
  ), { sqlCode: 'COLUMN_NOT_FOUND' });
  await assert.rejects(db.query(
    'SELECT EXISTS (SELECT n FROM items WHERE n / 0 > 0)',
  ), { sqlCode: 'DIVISION_BY_ZERO' });
});

test('constant conditional branches skip scalar subquery execution', async () => {
  const db = new SqlSession().register('items', memorySource(
    [{ name: 'n', type: 'integer' }], [[1], [2]],
  ));
  const prepared = await db.query(
    'SELECT FALSE AND EXISTS (SELECT 1), TRUE OR EXISTS (SELECT 1), ' +
      'TRUE AND EXISTS (SELECT 1), FALSE OR EXISTS (SELECT 1), ' +
      'IF(FALSE, (SELECT 1), (SELECT 2)), ' +
      'IF(TRUE, (SELECT 3), (SELECT 4)), ' +
      'COALESCE(5, (SELECT 6)), COALESCE(NULL, (SELECT 7)), ' +
      'COALESCE((SELECT NULL), NULL), ' +
      'CASE WHEN FALSE THEN (SELECT 8) ELSE (SELECT 9) END, ' +
      'CASE 1 WHEN 1 THEN (SELECT 10) ELSE (SELECT 11) END, ' +
      "CASE 1 WHEN '1' THEN (SELECT 12) ELSE (SELECT 13) END",
  );
  assert.deepEqual(prepared.rows, [[
    false, true, true, true, 2, 3, 5, 7, null, 9, 10, 12,
  ]]);
  assert.deepEqual(
    (await db.query('SELECT 1 WHERE FALSE AND EXISTS (SELECT 1)')).rows,
    [],
  );
  assert.deepEqual(
    (await db.query(
      'SELECT COUNT(*) FILTER (WHERE EXISTS (SELECT 1)), ' +
        'COUNT(1) FILTER (WHERE FALSE)',
    )).rows,
    [[1n, 0n]],
  );
  assert.deepEqual(
    (await db.query('SELECT ABS((SELECT -5))')).rows,
    [[5]],
  );
  const { rows } = await db.query(
    'SELECT CASE WHEN FALSE THEN (SELECT n FROM items) ELSE 3 END, ' +
    'IF(TRUE, 4, (SELECT n FROM items)), ' +
    'FALSE AND (SELECT n FROM items) = 1',
  );
  assert.deepEqual(rows, [[3, 4, false]]);
  await assert.rejects(db.query(
    'SELECT CASE WHEN n < 0 THEN (SELECT n FROM items) ELSE 3 END FROM items',
  ), { sqlCode: 'CARDINALITY_VIOLATION' });
});

test('counts filtered equijoins without expanding duplicate keys', async () => {
  const columns: Column[] = [
    { name: 'id', type: 'integer' }, { name: 'flag', type: 'integer' },
  ];
  const db = new SqlSession()
    .register('a', memorySource(columns, [[1, 0], [1, 1], [1, 1], [null, 1]]))
    .register('b', memorySource(columns, [[1, 1], [1, 1], [1, 0], [null, 1]]));
  const sql = 'SELECT count(*) FROM a JOIN b ON a.id = b.id ' +
    'WHERE a.flag = 1 AND b.flag = 1';
  assert.equal((await db.explain(sql)).operator, 'CountRows');
  assert.deepEqual((await db.query(sql)).rows, [[4n]]);
});
