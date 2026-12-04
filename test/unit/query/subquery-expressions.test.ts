import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  Evaluate,
  ScopeColumn,
} from '../../../src/expression/expression.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import type {
  Expr,
  ExprRef,
  SelectFromStatement,
} from '../../../src/parser/ast.ts';
import {
  aggregateOrder,
  collect,
  correlation,
  differingColumn,
  hasProjectionAggregate,
  outerKeyPredicate,
  referencedColumns,
} from '../../../src/query/subquery/subquery-expressions.ts';
import type { SqlRow } from '../../../src/values/values.ts';

function select(sql: string): SelectFromStatement {
  const statement = parseSql(sql);
  if (statement.type !== 'select') {
    throw new Error('Expected a SELECT statement');
  }
  return statement;
}

const inner: readonly ScopeColumn[] = [
  { name: 'id', qualifier: 'i', type: 'integer' },
];
const outer: readonly ScopeColumn[] = [
  { name: 'id', qualifier: 'o', type: 'integer' },
];
const innerRef: ExprRef = {
  type: 'ref', name: 'id', table: { name: 'i' },
};
const outerRef: ExprRef = {
  type: 'ref', name: 'id', table: { name: 'o' },
};

test('collects scalar, quantified, and conditionally skipped subqueries', () => {
  const quantified = collect(select(
    'SELECT o.id < ANY (SELECT i.id FROM items i) FROM outer_table o',
  ));
  assert.equal(quantified.length, 1);
  assert.equal(quantified[0]?.kind, 'ANY');
  assert.equal(quantified[0]?.comparison, '<');

  const skipped = collect(select(
    'SELECT FALSE AND EXISTS (SELECT 1) FROM outer_table',
  ));
  assert.equal(skipped[0]?.kind, 'exists');
  assert.equal(skipped[0]?.skipped, true);

  const scalar = collect(select('SELECT (SELECT 1)'));
  assert.equal(scalar[0]?.kind, 'scalar');

  const queryShapes: readonly (readonly [string, number])[] = [
    [
      'SELECT (WITH q AS (SELECT a.id FROM items a) ' +
        'SELECT q.id FROM q) FROM outer_table',
      2,
    ],
    ['SELECT (VALUES (1), (2)) FROM outer_table', 0],
    [
      'SELECT (SELECT id FROM a UNION SELECT id FROM b) FROM outer_table',
      2,
    ],
    [
      'SELECT (SELECT id FROM a UNION SELECT id FROM b ORDER BY id) ' +
        'FROM outer_table',
      2,
    ],
  ];
  for (const [sql, count] of queryShapes) {
    assert.equal(referencedColumns(select(sql)).length, count, sql);
  }
});

test('finds referenced columns and correlations in either operand order', () => {
  const query = select(
    'SELECT i.id FROM items i WHERE i.id IN (' +
      'SELECT o.id FROM outer_table o)',
  );
  assert.equal(referencedColumns(query).length, 3);

  assert.deepEqual(correlation(innerRef, outerRef, inner, outer), {
    inner: innerRef,
    outer: outerRef,
  });
  assert.deepEqual(correlation(outerRef, innerRef, inner, outer), {
    inner: innerRef,
    outer: outerRef,
  });
  assert.equal(correlation(
    { type: 'integer', value: '1' },
    { type: 'integer', value: '2' },
    inner,
    outer,
  ), undefined);
});

test('builds safe outer key predicates and rejects unsupported key values', () => {
  const read: Evaluate<SqlRow> = (row) => row[0] ?? null;
  const key = outerRef;
  const predicate = outerKeyPredicate(key, read, [[1], [null], [2n]], 2);
  assert(predicate?.type === 'binary');
  assert.equal(predicate.op, 'IN');
  assert.deepEqual(
    predicate.right.type === 'list'
      ? predicate.right.expressions.map((expression) =>
        expression.type === 'integer' ? expression.value : undefined
      )
      : [],
    ['1', '2'],
  );
  assert.deepEqual(outerKeyPredicate(key, read, [[null]], 2), {
    type: 'boolean', value: false,
  });
  assert.equal(outerKeyPredicate(key, read, [['not an integer']], 2),
    undefined);
  assert.equal(outerKeyPredicate(key, read, [[Number.MAX_SAFE_INTEGER + 1]], 2),
    undefined);
  assert.equal(outerKeyPredicate(key, read, [[1], [2]], 1), undefined);
});

test('detects differing correlation columns and aggregate ordering', () => {
  const residual: Expr = {
    type: 'binary', op: '!=', left: innerRef, right: outerRef,
  };
  assert.equal(differingColumn([residual], inner, outer), 0);
  assert.equal(differingColumn([{
    ...residual,
    right: innerRef,
  }], inner, outer), undefined);
  assert.equal(differingColumn([{
    ...residual,
    op: '=',
  }], inner, outer), undefined);
  assert.equal(differingColumn([{
    ...residual,
    left: outerRef,
    right: innerRef,
  }], inner, outer), 0);

  const nestedColumns = (qualifier: string): readonly ScopeColumn[] => [{
    name: 'payload',
    qualifier,
    type: 'struct',
    icebergFieldType: {
      type: 'struct',
      fields: [{ id: 2, name: 'child', type: 'int' }],
    },
  }];
  const nestedRef = (qualifier: string): ExprRef => ({
    type: 'ref',
    name: 'child',
    table: { path: [qualifier], name: 'payload' },
  });
  assert.equal(differingColumn([{
    ...residual,
    left: nestedRef('i'),
  }], nestedColumns('i'), outer), undefined);
  assert.equal(differingColumn([{
    ...residual,
    right: nestedRef('o'),
  }], inner, nestedColumns('o')), undefined);

  const doubleOuter: readonly ScopeColumn[] = [
    { name: 'id', qualifier: 'o', type: 'double' },
  ];
  assert.equal(differingColumn([residual], inner, doubleOuter), undefined);
  const booleanOuter: readonly ScopeColumn[] = [
    { name: 'id', qualifier: 'o', type: 'boolean' },
  ];
  assert.equal(differingColumn([residual], inner, booleanOuter), 0);

  const projection = select('SELECT COUNT(*) FROM items ORDER BY SUM(id)');
  assert.equal(hasProjectionAggregate(projection), true);
  assert.equal(aggregateOrder(projection)?.length, 1);
  assert.equal(hasProjectionAggregate(select('SELECT id FROM items')), false);
  const plainOrder = aggregateOrder(select('SELECT id FROM items ORDER BY id'));
  assert.equal(plainOrder?.length, 0);
});
