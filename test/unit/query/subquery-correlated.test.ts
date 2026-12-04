import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import type {
  Expr,
  ExprRef,
  SelectFromStatement,
  SelectStatement,
} from '../../../src/parser/ast.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import { correlated } from '../../../src/query/subquery/subquery-correlated.ts';
import type {
  Correlation,
  PlanQuery,
  Resolver,
  Subquery,
} from '../../../src/query/subquery/subquery-types.ts';
import type { SqlRow } from '../../../src/values/values.ts';

function statement(sql: string): SelectFromStatement {
  const parsed = parseSql(sql);
  if (parsed.type !== 'select') {
    throw new Error('Expected a SELECT statement');
  }
  return parsed;
}

function ref(name: string, table: string): ExprRef {
  return { type: 'ref', name, table: { name: table } };
}

function emptyRows(): AsyncIterable<SqlRow, void, unknown> {
  return (async function* (): AsyncGenerator<SqlRow, void, unknown> {})();
}

const plan: PlanQuery = (query: SelectStatement): Relation => {
  const columns = query.type === 'select'
    ? query.columns.map(({ alias }, index): ScopeColumn => ({
      name: alias?.name ?? `value_${index}`,
      type: 'integer',
    }))
    : [];
  return {
    columns,
    plan: { operator: 'Correlated test' },
    rows: emptyRows,
  };
};

function resolve(
  query: SelectFromStatement,
  {
    kind = 'scalar',
    inner,
    outer,
    matches = [],
    residual = [],
    filters = [],
  }: {
    kind?: Subquery['kind'];
    inner: readonly ScopeColumn[];
    outer: readonly ScopeColumn[];
    matches?: readonly Correlation[];
    residual?: readonly Expr[];
    filters?: readonly Expr[];
  },
): Resolver {
  const subquery: Subquery = {
    expression: { type: 'integer', value: '1' },
    statement: query,
    kind,
    skipped: false,
  };
  return correlated(
    subquery,
    query,
    matches,
    residual,
    filters,
    inner,
    outer,
    [],
    plan,
  );
}

test('normalizes correlation keys and projects repeated residual references', () => {
  const inner: readonly ScopeColumn[] = [
    { name: 'id', qualifier: 'i', type: 'integer' },
    { name: 'value', qualifier: 'i', type: 'double' },
  ];
  const outer: readonly ScopeColumn[] = [
    { name: 'id', qualifier: 'o', type: 'bigint' },
    { name: 'threshold', qualifier: 'o', type: 'integer' },
  ];
  const innerId = ref('id', 'i');
  const outerId = ref('id', 'o');
  const value = ref('value', 'i');
  const threshold = ref('threshold', 'o');
  const residual: Expr[] = [
    {
      type: 'binary', op: '>', left: value,
      right: { type: 'integer', value: '0' },
    },
    {
      type: 'binary', op: '<', left: value,
      right: { type: 'integer', value: '10' },
    },
    {
      type: 'binary', op: '>=', left: threshold,
      right: { type: 'integer', value: '0' },
    },
  ];
  const resolver = resolve(
    statement('SELECT i.id FROM inner_table i LIMIT 5 OFFSET 2'),
    {
      inner,
      outer,
      matches: [{ inner: innerId, outer: outerId }],
      residual,
    },
  );
  assert.equal(resolver.type, 'integer');
  assert.equal(resolver.outerExpressions?.length, 2);
  assert.equal(resolver.usesOuterKeySet, false);
});

test('chooses restricted keys only from compatible simple sources', () => {
  const inner: readonly ScopeColumn[] = [
    { name: 'id', qualifier: 'i', type: 'integer', distinctValues: 100 },
    { name: 'code', qualifier: 'i', type: 'bigint', distinctValues: 10 },
  ];
  const outer: readonly ScopeColumn[] = [
    { name: 'id', qualifier: 'o', type: 'integer' },
    { name: 'code', qualifier: 'o', type: 'bigint' },
  ];
  const matches = [
    { inner: ref('id', 'i'), outer: ref('id', 'o') },
    { inner: ref('code', 'i'), outer: ref('code', 'o') },
  ];
  const simple = statement('SELECT i.id FROM inner_table i');
  assert.equal(
    resolve(simple, { inner, outer, matches }).usesOuterKeySet,
    true,
  );

  const cross = statement(
    'SELECT i.id FROM inner_table i CROSS JOIN other_table x',
  );
  assert.equal(resolve(cross, { inner, outer, matches }).usesOuterKeySet, true);

  for (const sql of [
    'SELECT i.id FROM inner_table i INNER JOIN other_table x ON TRUE',
    'SELECT i.id FROM inner_table i JOIN other_table x USING (id)',
    'SELECT i.id FROM inner_table i NATURAL JOIN other_table x',
    'SELECT i.id FROM inner_table i LEFT JOIN other_table x ON TRUE',
  ]) {
    assert.equal(
      resolve(statement(sql), { inner, outer, matches }).usesOuterKeySet,
      false,
      sql,
    );
  }
});

test('rejects unsupported correlated clauses and handles unknown residual types', () => {
  const inner: readonly ScopeColumn[] = [
    { name: 'id', qualifier: 'i', type: 'integer' },
  ];
  const outer: readonly ScopeColumn[] = [
    { name: 'id', qualifier: 'o', type: 'integer' },
  ];
  const matches = [{ inner: ref('id', 'i'), outer: ref('id', 'o') }];
  assert.throws(
    () => resolve(statement('SELECT DISTINCT i.id FROM inner_table i'), {
      kind: 'scalar', inner, outer, matches,
    }),
    { sqlCode: 'UNSUPPORTED_FEATURE' },
  );
  assert.throws(
    () => resolve(statement(
      'SELECT row_number() OVER (ORDER BY i.id) FROM inner_table i',
    ), { inner, outer, matches }),
    { sqlCode: 'UNSUPPORTED_FEATURE' },
  );
  assert.throws(
    () => resolve(statement('SELECT i.id, i.id FROM inner_table i'), {
      kind: 'ANY', inner, outer, matches,
    }),
    /Quantified subquery must return exactly one column/,
  );

  const unknownOuter: readonly ScopeColumn[] = [
    { name: 'id', qualifier: 'o', type: 'unknown' },
  ];
  const innerId = ref('id', 'i');
  const outerId = ref('id', 'o');
  const exists = resolve(
    statement('SELECT DISTINCT i.id FROM inner_table i'),
    {
      kind: 'exists',
      inner,
      outer: unknownOuter,
      matches: [{ inner: innerId, outer: outerId }],
      residual: [{ type: 'binary', op: '!=', left: innerId, right: outerId }],
    },
  );
  assert.equal(exists.type, 'boolean');
});
