import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import type { Expr, From } from '../../../src/parser/ast.ts';
import {
  innerJoinsReorderable,
  joinConditionsSpanInputs,
} from '../../../src/session/join-reorder.ts';

const columns: readonly ScopeColumn[] = [
  { name: 'id', type: 'integer', qualifier: 'a' },
  { name: 'active', type: 'boolean', qualifier: 'a' },
  { name: 'id', type: 'integer', qualifier: 'b' },
  { name: 'id', type: 'integer', qualifier: 'c' },
];

function ref(table: string, name = 'id'): Expr {
  return { type: 'ref', name, table: { name: table } };
}

function eq(left: Expr, right: Expr): Expr {
  return { type: 'binary', op: '=', left, right };
}

function table(join?: From['join']): From {
  return { type: 'table', name: { name: 'source' }, ...(join && { join }) };
}

test('classifies reorderable inner joins and joins without predicates', () => {
  assert.deepEqual(innerJoinsReorderable([table(), table()]), {
    joinTypes: true,
    withoutOn: true,
  });
  assert.deepEqual(innerJoinsReorderable([
    table(), table({ type: 'INNER JOIN', on: eq(ref('a'), ref('b')) }),
  ]), { joinTypes: true, withoutOn: false });
  assert.deepEqual(innerJoinsReorderable([
    table(), table({ type: 'CROSS JOIN' }),
  ]), { joinTypes: true, withoutOn: true });
  for (const join of [
    { type: 'LEFT JOIN' as const },
    { type: 'INNER JOIN' as const, using: [{ name: 'id' }] },
    { type: 'INNER JOIN' as const, natural: true },
  ]) {
    assert.deepEqual(innerJoinsReorderable([table(), table(join)]), {
      joinTypes: false,
      withoutOn: false,
    });
  }
});

test('checks that join predicates span the current and prior inputs', () => {
  const sources = [
    table(),
    table({
      type: 'INNER JOIN',
      on: {
        type: 'binary',
        op: 'AND',
        left: eq(ref('a'), ref('b')),
        right: eq(ref('a', 'active'), { type: 'boolean', value: true }),
      },
    }),
  ];
  assert.equal(joinConditionsSpanInputs(
    sources,
    [[columns[0]!, columns[1]!], [columns[2]!]],
    columns.slice(0, 3),
  ), false);
  assert.equal(joinConditionsSpanInputs(
    [table(), table({ type: 'INNER JOIN', on: eq(ref('a'), ref('b')) })],
    [[columns[0]!, columns[1]!], [columns[2]!]],
    columns.slice(0, 3),
  ), true);
});

test('rejects unresolved, future, and non-spanning join conditions', () => {
  const inputColumns = [[columns[0]!], [columns[2]!], [columns[3]!]];
  const future = [
    table({ type: 'INNER JOIN', on: eq(ref('a'), ref('c')) }),
    table(),
    table(),
  ];
  assert.equal(joinConditionsSpanInputs(future, inputColumns, columns), false);

  const missing = [
    table(),
    table({ type: 'INNER JOIN', on: eq(ref('a'), ref('unknown')) }),
  ];
  assert.equal(joinConditionsSpanInputs(missing, inputColumns, columns), false);

  const localOnly = [
    table(),
    table({
      type: 'INNER JOIN', on: eq(ref('b'), { type: 'integer', value: '1' }),
    }),
  ];
  assert.equal(
    joinConditionsSpanInputs(localOnly, inputColumns, columns), false,
  );
});
