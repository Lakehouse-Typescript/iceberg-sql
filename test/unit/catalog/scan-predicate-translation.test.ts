import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Expr } from '../../../src/parser/ast.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import type { SqlValue } from '../../../src/values/values.ts';
import {
  allRowsPredicate,
  explainPredicate,
  translatePredicate,
} from '../../../src/table-source/scan-predicate.ts';

function expression(sql: string): Expr {
  const statement = parseSql(`SELECT ${sql}`);
  if (statement.type !== 'select') {
    throw new Error('Expected a SELECT expression');
  }
  const selected = statement.columns[0]?.expr;
  if (!selected) {
    throw new Error('Missing selected expression');
  }
  return selected;
}

const columns: readonly ScopeColumn[] = [
  { name: 'id', type: 'bigint' },
  { name: 'active', type: 'boolean' },
  { name: 'label', type: 'string' },
];

test('pushes timestamp date casts as exact UTC day ranges', () => {
  const timestamps: readonly ScopeColumn[] = [
    { name: 'ts', type: 'timestamp', icebergType: 'timestamp' },
    { name: 'z', type: 'timestamptz', icebergType: 'timestamptz_ns' },
  ];
  const column: [string] = ['ts'];
  const start = -86_400_000_000n;
  const range = { op: 'and', predicates: [
    { op: 'gte', column, value: start },
    { op: 'lt', column, value: 0n },
  ] };
  assert.deepEqual(
    translatePredicate(
      expression("CAST(ts AS DATE) = DATE '1969-12-31'"), timestamps, [],
    ),
    { predicate: range, exact: true },
  );
  assert.deepEqual(
    translatePredicate(
      expression("DATE '1969-12-31' < CAST(ts AS DATE)"), timestamps, [],
    ),
    { predicate: { op: 'gte', column, value: 0n }, exact: true },
  );
  assert.deepEqual(
    translatePredicate(
      expression("CAST(z AS DATE) <= DATE '1970-01-01'"), timestamps, [],
    ),
    {
      predicate: { op: 'lt', column: ['z'], value: 86_400_000_000_000n },
      exact: true,
    },
  );
  assert.deepEqual(
    translatePredicate(
      expression("CAST(ts AS DATE) IS DISTINCT FROM DATE '1969-12-31'"),
      timestamps, [],
    ),
    { predicate: { op: 'or', predicates: [
      { op: 'is-null', column },
      { op: 'or', predicates: [
        { op: 'lt', column, value: start },
        { op: 'gte', column, value: 0n },
      ] },
    ] }, exact: true },
  );
  assert.deepEqual(
    translatePredicate(
      expression("CAST(ts AS DATE) = DATE '1969-12-31'"),
      timestamps, [], 'check',
    ),
    { predicate: { op: 'or', predicates: [
      range, { op: 'is-null', column },
    ] }, exact: true },
  );
  assert.equal(
    translatePredicate(
      expression("CAST(ts AS DATE) = DATE '1969-12-31'"),
      [{ name: 'ts', type: 'timestamp' }], [],
    ),
    undefined,
  );
});

test('translates comparisons, tests, negation, and reversed operands exactly', () => {
  assert.deepEqual(translatePredicate(expression('id = 4'), columns, []), {
    predicate: { op: 'eq', column: ['id'], value: 4n },
    exact: true,
  });
  assert.deepEqual(translatePredicate(expression('4 < id'), columns, []), {
    predicate: { op: 'gt', column: ['id'], value: 4n },
    exact: true,
  });
  assert.deepEqual(
    translatePredicate(expression('NOT (id >= 9)'), columns, []),
    {
      predicate: { op: 'lt', column: ['id'], value: 9n },
      exact: true,
    },
  );
  assert.deepEqual(
    translatePredicate(expression('label IS NULL'), columns, []),
    {
      predicate: { op: 'is-null', column: ['label'] },
      exact: true,
    },
  );
  assert.deepEqual(
    translatePredicate(expression('active IS NOT TRUE'), columns, []),
    {
      predicate: { op: 'or', predicates: [
        { op: 'eq', column: ['active'], value: false },
        { op: 'is-null', column: ['active'] },
      ] },
      exact: true,
    },
  );
  assert.deepEqual(
    translatePredicate(expression('id IS DISTINCT FROM NULL'), columns, []),
    {
      predicate: { op: 'not-null', column: ['id'] },
      exact: true,
    },
  );
});

test('translates IN, BETWEEN, boolean logic, and CHECK null semantics', () => {
  assert.deepEqual(
    translatePredicate(expression('id IN (1, 2, NULL)'), columns, []),
    {
      predicate: { op: 'in', column: ['id'], values: [1n, 2n] },
      exact: true,
    },
  );
  assert.deepEqual(
    translatePredicate(expression('id NOT IN (1, NULL)'), columns, []),
    {
      predicate: { op: 'and', predicates: [
        { op: 'is-null', column: ['id'] },
        { op: 'not-null', column: ['id'] },
      ] },
      exact: true,
    },
  );
  assert.deepEqual(
    translatePredicate(expression('id BETWEEN 3 AND 8'), columns, []),
    {
      predicate: { op: 'and', predicates: [
        { op: 'gte', column: ['id'], value: 3n },
        { op: 'lte', column: ['id'], value: 8n },
      ] },
      exact: true,
    },
  );
  assert.deepEqual(
    translatePredicate(expression('id = 1'), columns, [], 'check'),
    {
      predicate: { op: 'or', predicates: [
        { op: 'eq', column: ['id'], value: 1n },
        { op: 'is-null', column: ['id'] },
      ] },
      exact: true,
    },
  );
  assert.equal(
    translatePredicate(expression('id > 1 OR length(label) > 2'), columns, []),
    undefined,
  );
  assert.equal(
    translatePredicate(expression('id > 1 AND length(label) > 2'), columns, [])
      ?.exact,
    false,
  );
  assert.equal(
    translatePredicate(expression('id > 1.5'), columns, []),
    undefined,
  );

  assert.deepEqual(
    translatePredicate(expression('TRUE'), columns, [])?.predicate,
    {
      op: 'or',
      predicates: [
        { op: 'is-null', column: ['id'] },
        { op: 'not-null', column: ['id'] },
      ],
    },
  );
  assert.deepEqual(
    translatePredicate(expression('NULL'), columns, [], 'check')?.predicate,
    {
      op: 'or',
      predicates: [
        { op: 'is-null', column: ['id'] },
        { op: 'not-null', column: ['id'] },
      ],
    },
  );
  assert.deepEqual(
    translatePredicate(expression('id NOT IN (1, NULL)'), columns, [], 'check')
      ?.predicate,
    {
      op: 'or',
      predicates: [
        { op: 'is-null', column: ['id'] },
        { op: 'and', predicates: [
          { op: 'neq', column: ['id'], value: 1n },
        ] },
      ],
    },
  );
  assert.deepEqual(
    translatePredicate(expression('id NOT IN (1, 2)'), columns, [])?.predicate,
    {
      op: 'and',
      predicates: [
        { op: 'not-null', column: ['id'] },
        { op: 'neq', column: ['id'], value: 1n },
        { op: 'neq', column: ['id'], value: 2n },
      ],
    },
  );
  assert.deepEqual(
    translatePredicate(expression('id != 1'), columns, [], 'check')?.predicate,
    {
      op: 'or',
      predicates: [
        { op: 'neq', column: ['id'], value: 1n },
        { op: 'is-null', column: ['id'] },
      ],
    },
  );
});

test('translates boolean references and declines unsupported predicates', () => {
  assert.deepEqual(translatePredicate(expression('active'), columns, []), {
    predicate: { op: 'eq', column: ['active'], value: true },
    exact: true,
  });
  assert.deepEqual(translatePredicate(expression('NOT active'), columns, []), {
    predicate: { op: 'eq', column: ['active'], value: false },
    exact: true,
  });
  assert.equal(
    translatePredicate(expression('label IS TRUE'), columns, []),
    undefined,
  );
  assert.equal(
    translatePredicate(expression('missing = 1'), columns, []),
    undefined,
  );
  assert.deepEqual(
    translatePredicate(expression('id IS DISTINCT FROM 4'), columns, [])
      ?.predicate,
    {
      op: 'or',
      predicates: [
        { op: 'is-null', column: ['id'] },
        { op: 'neq', column: ['id'], value: 4n },
      ],
    },
  );
  assert.deepEqual(
    translatePredicate(expression('id NOT IN (1, 2)'), columns, [], 'check')
      ?.predicate,
    {
      op: 'or',
      predicates: [
        { op: 'and', predicates: [
          { op: 'neq', column: ['id'], value: 1n },
          { op: 'neq', column: ['id'], value: 2n },
        ] },
        { op: 'is-null', column: ['id'] },
      ],
    },
  );
  assert.deepEqual(translatePredicate({
    type: 'binary',
    op: 'IN',
    left: { type: 'ref', name: 'id' },
    right: { type: 'list', expressions: [] },
  }, columns, [])?.predicate, {
    op: 'and',
    predicates: [
      { op: 'is-null', column: ['id'] },
      { op: 'not-null', column: ['id'] },
    ],
  });
  assert.equal(translatePredicate(undefined, columns, []), undefined);
  assert.equal(
    translatePredicate(expression('missing IS NULL'), columns, []),
    undefined,
  );
  assert.equal(
    translatePredicate(expression('id IN (1.5)'), columns, []),
    undefined,
  );
  assert.equal(
    translatePredicate(expression('id = other'), columns, []),
    undefined,
  );
  assert.equal(
    translatePredicate(expression('missing IN (1)'), columns, []),
    undefined,
  );
  assert.equal(
    translatePredicate(expression('id IN (other)'), columns, []),
    undefined,
  );
  assert.equal(
    translatePredicate(expression('id IN (1e30)'), columns, []),
    undefined,
  );
  assert.equal(
    translatePredicate(
      expression("id IN (CAST('bad' AS BIGINT))"), columns, [],
    ),
    undefined,
  );
});

test('covers predicate translation for null, CHECK, logic, and error paths', () => {
  const allRows = {
    op: 'or',
    predicates: [
      { op: 'is-null', column: ['id'] },
      { op: 'not-null', column: ['id'] },
    ],
  };
  assert.deepEqual(
    translatePredicate(expression('active IS TRUE'), columns, []),
    { predicate: { op: 'eq', column: ['active'], value: true }, exact: true },
  );
  assert.deepEqual(
    translatePredicate(expression('active IS FALSE'), columns, []),
    { predicate: { op: 'eq', column: ['active'], value: false }, exact: true },
  );
  assert.deepEqual(
    translatePredicate(expression('active IS NOT FALSE'), columns, []),
    {
      predicate: { op: 'or', predicates: [
        { op: 'eq', column: ['active'], value: true },
        { op: 'is-null', column: ['active'] },
      ] },
      exact: true,
    },
  );
  assert.deepEqual(
    translatePredicate(expression('label IS NOT NULL'), columns, [])?.predicate,
    { op: 'not-null', column: ['label'] },
  );
  assert.deepEqual(
    translatePredicate(expression('NOT (active IS TRUE)'), columns, []),
    {
      predicate: { op: 'or', predicates: [
        { op: 'eq', column: ['active'], value: false },
        { op: 'is-null', column: ['active'] },
      ] },
      exact: true,
    },
  );
  assert.deepEqual(
    translatePredicate(expression('id = 1 OR active'), columns, [])?.predicate,
    { op: 'or', predicates: [
      { op: 'eq', column: ['id'], value: 1n },
      { op: 'eq', column: ['active'], value: true },
    ] },
  );
  assert.deepEqual(
    translatePredicate(expression('id IN (1, NULL)'), columns, [], 'check'),
    { predicate: allRows, exact: true },
  );
  assert.deepEqual(
    translatePredicate(
      expression('id IN (1)'), columns, [], 'check',
    )?.predicate,
    { op: 'or', predicates: [
      { op: 'in', column: ['id'], values: [1n] },
      { op: 'is-null', column: ['id'] },
    ] },
  );
  assert.deepEqual(
    translatePredicate(expression('id NOT IN (NULL)'), columns, [], 'check'),
    { predicate: allRows, exact: true },
  );
  assert.deepEqual(
    translatePredicate(expression('id IS NOT DISTINCT FROM NULL'), columns, [])
      ?.predicate,
    { op: 'is-null', column: ['id'] },
  );
  assert.deepEqual(
    translatePredicate(expression('id = NULL'), columns, [])?.predicate,
    { op: 'and', predicates: [
      { op: 'is-null', column: ['id'] },
      { op: 'not-null', column: ['id'] },
    ] },
  );
  assert.deepEqual(
    translatePredicate(expression('id != 1'), columns, [])?.predicate,
    { op: 'and', predicates: [
      { op: 'not-null', column: ['id'] },
      { op: 'neq', column: ['id'], value: 1n },
    ] },
  );
  assert.equal(
    translatePredicate(expression('length(label) > 2 AND id > 1'), columns, [])
      ?.exact,
    false,
  );
  assert.deepEqual(
    translatePredicate(expression('active'), columns, [], 'check')?.predicate,
    { op: 'or', predicates: [
      { op: 'eq', column: ['active'], value: true },
      { op: 'is-null', column: ['active'] },
    ] },
  );
  assert.equal(translatePredicate(expression('id'), columns, []), undefined);
  assert.equal(
    translatePredicate(expression('1 IS NULL'), columns, []),
    undefined,
  );
  assert.equal(
    translatePredicate(expression('id + 1'), columns, []),
    undefined,
  );
  assert.equal(translatePredicate(expression('TRUE'), [], []), undefined);
  assert.equal(translatePredicate({
    type: 'binary',
    op: '=',
    left: { type: 'ref', name: 'id' },
    right: { type: 'double', value: '1' },
  }, columns, []), undefined);
  assert.equal(translatePredicate({
    type: 'binary',
    op: '=',
    left: { type: 'ref', name: 'amount' },
    right: { type: 'double', value: '1' },
  }, [{ name: 'amount', type: 'decimal' }], []), undefined);
  assert.equal(
    translatePredicate(
      expression("id = CAST('999999999999999999999999999999' AS BIGINT)"),
      columns,
      [],
    ),
    undefined,
  );
  assert.throws(
    () => translatePredicate(expression('id = $1'), columns, []),
    /Missing SQL parameter \$1/,
  );
});

test('builds safe full-table predicates and explains every predicate form', () => {
  assert.deepEqual(allRowsPredicate(columns), {
    op: 'or',
    predicates: [
      { op: 'is-null', column: ['id'] },
      { op: 'not-null', column: ['id'] },
    ],
  });
  assert.throws(() => allRowsPredicate([]), /at least one column/);
  assert.equal(
    explainPredicate({ op: 'runtime', evaluate: () => true }),
    '<residual predicate>',
  );
  assert.equal(explainPredicate({
    op: 'and',
    predicates: [
      { op: 'eq', column: ['a"b', 'c'], value: 'say "hi"' },
      { op: 'in', column: ['id'], values: [1, 2n] },
      { op: 'is-null', column: ['missing'] },
      { op: 'not-null', column: ['present'] },
    ],
  }), '("a""b"."c" = "say ""hi""" AND "id" IN (1, 2) AND ' +
    '"missing" IS NULL AND "present" IS NOT NULL)');
});

test('keeps SQL double comparisons out of Iceberg predicate pushdown', () => {
  const doubleColumns: readonly ScopeColumn[] = [{
    name: 'value', type: 'double',
  }];
  for (const predicate of ['value = 0', 'value < 0', 'value > 1e308']) {
    assert.equal(
      translatePredicate(expression(predicate), doubleColumns, []),
      undefined,
      predicate,
    );
  }
});

test('pushes IN subquery values without turning membership into exclusion', () => {
  const predicate = expression('id IN (SELECT id FROM matched)');
  assert.equal(predicate.type, 'binary');
  const values = new Map<Expr, readonly SqlValue[]>([
    [predicate, [2n, 4n]],
  ]);

  assert.deepEqual(
    translatePredicate(predicate, columns, [], 'where', values),
    {
      predicate: { op: 'in', column: ['id'], values: [2n, 4n] },
      exact: true,
    },
  );
});
