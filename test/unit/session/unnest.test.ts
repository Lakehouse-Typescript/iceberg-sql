import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Expr, From, Join } from '../../../src/parser/ast.ts';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import type { SqlRow, SqlValue } from '../../../src/values/values.ts';
import { unnestColumns, unnestRelation } from '../../../src/session/unnest.ts';

type UnnestFrom = Extract<From, { type: 'unnest' }>;

function unnest(
  value: Expr = { type: 'ref', name: 'items' },
  options: Partial<UnnestFrom> = {},
): UnnestFrom {
  return {
    type: 'unnest',
    value,
    alias: 'u',
    ordinality: false,
    ...options,
  };
}

function relation(
  columns: readonly ScopeColumn[],
  rows: readonly SqlRow[],
): Relation {
  return {
    columns,
    plan: { operator: 'Values' },
    async *rows() {
      yield* rows;
    },
  };
}

const listColumn: ScopeColumn = {
  name: 'items',
  type: 'list',
  icebergFieldType: { type: 'list', element: 'int' },
};

test('uses nested Iceberg list and map element types in UNNEST columns', () => {
  const list = unnest(undefined, {
    columnNames: [{ name: 'item' }, { name: 'position' }],
    ordinality: true,
  });
  assert.deepEqual(
    unnestColumns(list, [listColumn], []).map(
      ({ name, type, icebergType, qualifier }) =>
        [name, type, icebergType, qualifier],
    ),
    [
      ['item', 'integer', 'int', 'u'],
      ['position', 'bigint', undefined, 'u'],
    ],
  );

  const map = unnest({ type: 'ref', name: 'attributes' }, {
    columnNames: [{ name: 'k' }, { name: 'v' }],
  });
  assert.deepEqual(unnestColumns(map, [{
    name: 'attributes',
    type: 'map',
    icebergFieldType: { type: 'map', key: 'string', value: 'long' },
  }], []).map(
    ({ name, type, icebergType, qualifier }) =>
      [name, type, icebergType, qualifier],
  ), [
    ['k', 'string', 'string', 'u'],
    ['v', 'bigint', 'long', 'u'],
  ]);
});

test('rejects scalar UNNEST values and aliases beyond the output width', () => {
  assert.throws(
    () => unnestColumns(unnest({ type: 'ref', name: 'n' }), [
      { name: 'n', type: 'integer' },
    ], []),
    { sqlCode: 'INVALID_ARGUMENT', message: 'UNNEST requires a list or map' },
  );
  assert.throws(
    () => unnestColumns(unnest(undefined, {
      columnNames: [{ name: 'one' }, { name: 'two' }],
    }), [listColumn], []),
    { sqlCode: 'INVALID_ARGUMENT', message: 'Too many column aliases for u' },
  );
});

test('unnests typed maps and preserves ordinality', async () => {
  const mapColumn: ScopeColumn = {
    name: 'attributes',
    type: 'map',
    icebergFieldType: { type: 'map', key: 'string', value: 'int' },
  };
  const map: SqlValue = {
    kind: 'map',
    entries: [['color', 'blue'], ['size', 3]],
  };
  const result = unnestRelation(
    unnest({ type: 'ref', name: 'attributes' }, {
      ordinality: true,
      columnNames: [
        { name: 'attribute' }, { name: 'value' }, { name: 'position' },
      ],
    }),
    relation([mapColumn], [[map]]),
    [],
  );
  assert.deepEqual(await Array.fromAsync(result.rows()), [
    [map, 'color', 'blue', 1n],
    [map, 'size', 3, 2n],
  ]);
});

test('LEFT UNNEST applies its predicate and null-extends unmatched inputs', async () => {
  const rows: SqlRow[] = [
    [1, { kind: 'list', elements: [1, 2] }],
    [2, null],
    [3, { kind: 'list', elements: [0] }],
  ];
  const on: Expr = {
    type: 'binary',
    op: '>',
    left: { type: 'ref', name: 'item', table: { name: 'u' } },
    right: { type: 'integer', value: '1' },
  };
  const result = unnestRelation(
    unnest({ type: 'ref', name: 'items' }, {
      join: { type: 'LEFT JOIN', on },
      columnNames: [{ name: 'item' }],
    }),
    relation([
      { name: 'id', type: 'integer' },
      { ...listColumn, name: 'items' },
    ], rows),
    [],
  );
  assert.deepEqual(await Array.fromAsync(result.rows()), [
    [1, { kind: 'list', elements: [1, 2] }, 2],
    [2, null, null],
    [3, { kind: 'list', elements: [0] }, null],
  ]);
});

test('rejects unsupported UNNEST joins and runtime scalar values', async () => {
  const input = relation([listColumn], [['not a list']]);
  const unsupported = [
    { type: 'RIGHT JOIN' },
    { type: 'FULL JOIN' },
    { type: 'INNER JOIN', using: [{ name: 'item' }] },
    { type: 'CROSS JOIN', natural: true },
  ] satisfies Join[];
  for (const join of unsupported) {
    assert.throws(
      () => unnestRelation(unnest(undefined, { join }), input, []),
      { sqlCode: 'UNSUPPORTED_FEATURE' },
    );
  }
  const result = unnestRelation(unnest(), input, []);
  await assert.rejects(Array.fromAsync(result.rows()), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'UNNEST requires a list or map',
  });
});
