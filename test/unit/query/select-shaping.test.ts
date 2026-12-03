import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requireValue } from '../../../src/shared/require-value.ts';
import {
  expressionChildren,
  expressionKey,
  selectExpressions,
} from '../../../src/expression/expression.ts';
import type {
  ExpressionContext,
  ScopeColumn,
} from '../../../src/expression/expression.ts';
import {
  aliasExpression,
  estimatePageRows,
  expandColumns,
  groupingAliasExpression,
  queryBound,
  resolveAliasReferences,
  resolveHavingAliasReferences,
  rowNumberLimit,
  selectedName,
  validateGrouping,
} from '../../../src/query/select/select-shaping.ts';
import type { Expr, SelectedColumn } from '../../../src/parser/ast.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';

function columns(sql: string): SelectedColumn[] {
  const statement = parseSql(`SELECT ${sql}`);
  assert.equal(statement.type, 'select');
  return statement.columns;
}

function expression(sql: string): Expr {
  const selected = columns(sql)[0];
  assert(selected);
  return selected.expr;
}

test('expands wildcards and resolves SELECT aliases in expressions', () => {
  const scope: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer', qualifier: 't' },
    { name: 'secret', type: 'string', qualifier: 't', hidden: true },
    { name: 'label', type: 'string', qualifier: 'u' },
  ];
  assert.deepEqual(expandColumns(columns('*'), scope).map(({ sourceSlot }) =>
    sourceSlot), [0, 2]);
  const explicitItem = columns('id AS key');
  assert.deepEqual(expandColumns(explicitItem, scope), explicitItem);
  assert.deepEqual(
    expandColumns(columns('t.*'), scope).map(({ expr }) => expr),
    [{ type: 'ref', name: 'id', table: { name: 't', schema: undefined } }],
  );
  assert.deepEqual(expandColumns(columns('missing.*'), scope), []);
  assert.deepEqual(expandColumns(null, scope), []);

  const items = columns('id AS key, label AS value');
  assert.equal(
    selectedName(requireValue(items[0], 'Expected a column')), 'key',
  );
  assert.equal(
    selectedName(requireValue(columns('id')[0], 'Expected a column')),
    'id',
  );
  assert.equal(
    selectedName(requireValue(
      columns('payload.amount')[0], 'Expected a column',
    )),
    'amount',
  );
  const field: Expr = {
    type: 'field',
    value: { type: 'ref', name: 'key' },
    name: 'amount',
  };
  assert.equal(selectedName({ expr: field }), 'amount');
  assert.equal(
    selectedName(requireValue(columns('count(*)')[0], 'Expected a column')),
    'count_star()',
  );
  assert.equal(
    selectedName(requireValue(
      columns('count(DISTINCT t.id)')[0], 'Expected a column',
    )),
    'count(DISTINCT t.id)',
  );
  assert.equal(
    selectedName(requireValue(
      columns('coalesce(id, 0)')[0], 'Expected a column',
    )),
    'coalesce',
  );
  assert.equal(
    selectedName(requireValue(
      columns('EXTRACT(YEAR FROM ts)')[0], 'Expected a column',
    )),
    'extract',
  );
  assert.equal(
    selectedName(requireValue(
      columns('SUBSTRING(value FROM 1)')[0], 'Expected a column',
    )),
    'substring',
  );
  assert.equal(
    selectedName(requireValue(columns('1')[0], 'Expected a column')),
    '?column?',
  );

  assert.deepEqual(aliasExpression(expression('1'), items), expression('id'));
  assert.deepEqual(aliasExpression(expression('KEY'), items), expression('id'));
  assert.deepEqual(
    resolveAliasReferences(expression('key + value'), items),
    expression('id + label'),
  );
  assert.deepEqual(
    aliasExpression(expression("value LIKE key ESCAPE '!'"), items),
    expression("label LIKE id ESCAPE '!'"),
  );
  assert.throws(() => aliasExpression(expression('3'), items), {
    sqlCode: 'INVALID_ARGUMENT',
  });
  assert.throws(() => aliasExpression(
    expression('key'), columns('id AS key, label AS key'),
  ), { sqlCode: 'AMBIGUOUS_COLUMN' });

  for (const sql of [
    'value[1]',
    'payload.amount',
    '-key',
    'CAST(key AS INTEGER)',
    'key BETWEEN 1 AND 2',
    'SUBSTRING(value FROM key FOR 2)',
    'EXTRACT(YEAR FROM timestamp_value)',
    'CASE key WHEN 1 THEN value ELSE key END',
    'CASE WHEN key > 0 THEN value ELSE key END',
    'coalesce(key, value)',
    'key IN (1, 2)',
    'COUNT(*) FILTER (WHERE key > 0) OVER ' +
      '(PARTITION BY value ORDER BY key ROWS BETWEEN 1 PRECEDING AND ' +
      'CURRENT ROW)',
  ]) {
    assert(aliasExpression(expression(sql), items));
  }
  assert.deepEqual(aliasExpression(field, items), {
    ...field,
    value: expression('id'),
  });
});

test('resolves HAVING aliases outside aggregate expressions', () => {
  const items = columns('id AS key, value AS amount');
  assert.deepEqual(
    resolveHavingAliasReferences(expression('key'), items),
    expression('id'),
  );
  assert.deepEqual(
    resolveHavingAliasReferences(expression('key + SUM(value)'), items),
    expression('id + SUM(value)'),
  );

  const aggregateAlias = expression('SUM(key)');
  assert.equal(
    resolveHavingAliasReferences(aggregateAlias, items),
    aggregateAlias,
  );
  const unrelated = expression('unlisted > 0');
  assert.equal(
    resolveHavingAliasReferences(unrelated, items),
    unrelated,
  );
  const qualified = expression('t.key');
  assert.equal(
    resolveHavingAliasReferences(qualified, items),
    qualified,
  );
  assert.throws(() => resolveHavingAliasReferences(
    expression('key'), columns('id AS key, value AS KEY'),
  ), { sqlCode: 'AMBIGUOUS_COLUMN' });
});

test('resolves GROUP BY aliases after input names and positions', () => {
  const items = columns('id AS key, value AS amount');
  const scope: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer' },
    { name: 'value', type: 'integer' },
  ];

  assert.deepEqual(groupingAliasExpression(expression('key'), items, scope),
    expression('id'));
  assert.deepEqual(groupingAliasExpression(expression('value'), items, scope),
    expression('value'));
  assert.deepEqual(
    groupingAliasExpression(expression('unselected'), items, scope),
    expression('unselected'),
  );
  assert.deepEqual(groupingAliasExpression(expression('1'), items, scope),
    expression('id'));
  assert.deepEqual(
    groupingAliasExpression(expression('key + amount'), items, scope),
    expression('id + value'),
  );
  const list: Expr = {
    type: 'list',
    expressions: [
      { type: 'ref', name: 'key' },
      { type: 'ref', name: 'amount' },
    ],
  };
  assert.deepEqual(resolveAliasReferences(list, items), {
    type: 'list', expressions: [expression('id'), expression('value')],
  });
});

test('walks fields and canonicalizes date fallback references', () => {
  const field: Expr = {
    type: 'field',
    value: { type: 'ref', name: 'payload' },
    name: 'amount',
  };
  assert.deepEqual(expressionChildren(field), [field.value]);
  const statement = parseSql('SELECT payload');
  assert.equal(statement.type, 'select');
  if (statement.type === 'select') {
    assert.deepEqual(selectExpressions(statement), [expression('payload')]);
  }

  const fallback: Expr = {
    type: 'ref', name: 'missing', dateFallback: '2024-01-01',
  };
  assert.equal(
    expressionKey(fallback, []),
    '{"date":"2024-01-01"}',
  );
  assert.equal(
    expressionKey(fallback, [{ name: 'missing', type: 'date' }]),
    '{"column":0,"path":[]}',
  );
});

test('validates grouping and infers safe row-number bounds', () => {
  const scope: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer' },
  ];
  const context: ExpressionContext = { columns: scope, parameters: [] };
  const grouped = new Map([[expressionKey(expression('id'), scope), 0]]);
  assert.doesNotThrow(() =>
    validateGrouping(expression('id'), grouped, context));
  assert.doesNotThrow(() =>
    validateGrouping(expression('sum(id)'), new Map(), context));
  assert.doesNotThrow(() =>
    validateGrouping(expression('grouping(id)'), new Map(), context));
  assert.throws(
    () => validateGrouping(expression('id + 1'), new Map(), context),
    { sqlCode: 'INVALID_ARGUMENT', message: /must appear in GROUP BY/ },
  );
  assert.doesNotThrow(() =>
    validateGrouping(expression('COUNT(*) OVER (ORDER BY id)'), grouped,
      context));

  const source: Relation = {
    columns: [{ name: 'row_number', type: 'bigint' }, ...scope],
    plan: { operator: 'Scan' },
    rows: async function* () {},
    rowNumber: { slot: 0, async *rows() {} },
  };
  assert.equal(rowNumberLimit(source, [expression('row_number < 5')]), 4);
  assert.equal(rowNumberLimit(source, [expression('row_number <= 5')]), 5);
  assert.equal(rowNumberLimit(source, [expression('row_number = 1024')]), 1024);
  assert.equal(
    rowNumberLimit(source, [expression('row_number > 5')]), undefined,
  );
  assert.equal(
    rowNumberLimit(source, [expression('row_number <= 1025')]), undefined,
  );
  assert.equal(
    rowNumberLimit(source, [expression('row_number = 0')]), undefined,
  );
  const nestedSource: Relation = {
    ...source,
    columns: [{
      name: 'payload',
      qualifier: 'table',
      type: 'struct',
      icebergFieldType: {
        type: 'struct',
        fields: [{ id: 1, name: 'id', type: 'int' }],
      },
    }],
  };
  const nestedFilter: Expr = {
    type: 'binary',
    op: '<',
    left: {
      type: 'ref',
      name: 'id',
      table: { name: 'payload', path: ['table'] },
    },
    right: { type: 'integer', value: '5' },
  };
  assert.equal(rowNumberLimit(nestedSource, [nestedFilter]), undefined);
  const { rowNumber, ...sourceWithoutRowNumber } = source;
  void rowNumber;
  assert.equal(rowNumberLimit(sourceWithoutRowNumber, [
    expression('row_number < 5'),
  ]), undefined);
  assert.equal(rowNumberLimit(source, []), undefined);
});

test('validates query bounds and estimates paged result sizes', () => {
  const context: ExpressionContext = { columns: [], parameters: [] };
  assert.equal(queryBound(undefined, context, 7), 7);
  assert.equal(queryBound(expression('5'), context, 7), 5);
  assert.throws(() => queryBound(expression('NULL'), context, 7), {
    sqlCode: 'INVALID_ARGUMENT',
    message: /must not be NULL/,
  });
  assert.throws(() => queryBound(expression('-1'), context, 7), {
    sqlCode: 'INVALID_ARGUMENT',
    message: /nonnegative safe integers/,
  });
  assert.throws(() => queryBound(expression('1.5'), context, 7), {
    sqlCode: 'INVALID_ARGUMENT',
    message: /nonnegative safe integers/,
  });

  assert.equal(estimatePageRows(undefined, Infinity, 10), undefined);
  assert.equal(estimatePageRows(undefined, 5, 10), 5);
  assert.equal(estimatePageRows(10, 5, 2), 5);
  assert.equal(estimatePageRows(10, Infinity, 12), 0);
});
