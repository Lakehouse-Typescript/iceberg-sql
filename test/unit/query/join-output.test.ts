import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Join } from '../../../src/parser/ast.ts';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import { namedJoinColumns } from '../../../src/query/join/join-output.ts';

const left: readonly ScopeColumn[] = [
  { name: 'id', type: 'integer', qualifier: 'l', nullable: false },
  { name: 'left_value', type: 'string', qualifier: 'l' },
];
const right: readonly ScopeColumn[] = [
  { name: 'id', type: 'integer', qualifier: 'r', nullable: false },
  { name: 'right_value', type: 'string', qualifier: 'r' },
];

test('merges named join keys for semi, left, and right joins', () => {
  const using: Join = { type: 'INNER JOIN', using: [{ name: 'id' }] };
  assert.equal(
    namedJoinColumns(left, right, { type: 'INNER JOIN' }), undefined,
  );
  assert.equal(
    namedJoinColumns(left, right, { type: 'INNER JOIN' }), undefined,
  );

  const semi = namedJoinColumns(left, right, {
    type: 'SEMI JOIN', using: [{ name: 'id' }],
  });
  assert(semi);
  assert.deepEqual(semi.columns, left);
  assert.deepEqual(semi.project([7, 'left', 7, 'right']), [7, 'left']);

  const leftJoin = namedJoinColumns(left, right, {
    ...using,
    type: 'LEFT JOIN',
  });
  assert(leftJoin);
  assert.equal(leftJoin.columns[1]?.nullable, true);
  assert.equal(leftJoin.columns[1]?.joinInputNullable, false);
  assert.deepEqual(leftJoin.project([7, 'left', 7, 'right']), [
    7, 7, 'left', 'right',
  ]);

  const rightJoin = namedJoinColumns(left, right, {
    ...using,
    type: 'RIGHT JOIN',
  });
  assert(rightJoin);
  assert.equal(rightJoin.columns[1]?.nullable, true);
  assert.deepEqual(rightJoin.project([7, 'left', 7, 'right']), [
    7, 7, 'left', 'right',
  ]);
});

test('coalesces full join keys and promotes floating and decimal storage', () => {
  const full = namedJoinColumns(
    [{ name: 'score', type: 'double', qualifier: 'l', icebergType: 'float' }],
    [{ name: 'score', type: 'double', qualifier: 'r', icebergType: 'float' }],
    { type: 'FULL JOIN', using: [{ name: 'score' }] },
  );
  assert(full);
  assert.equal(full.columns[0]?.icebergType, 'float');
  assert.deepEqual(full.project([null, 2.5]), [2.5, null, 2.5]);

  const decimalFull = namedJoinColumns(
    [{
      name: 'amount', type: 'decimal', qualifier: 'l',
      icebergType: 'decimal(12,2)',
    }],
    [{
      name: 'amount', type: 'decimal', qualifier: 'r',
      icebergType: 'decimal(12,5)',
    }],
    { type: 'FULL JOIN', using: [{ name: 'amount' }] },
  );
  assert.equal(decimalFull?.columns[0]?.icebergType, 'decimal(38,5)');
});

test('discovers natural keys and validates USING columns', () => {
  const natural = namedJoinColumns(
    [
      { name: 'id', type: 'integer', qualifier: 'l' },
      { name: 'left_only', type: 'integer', qualifier: 'l' },
    ],
    [
      { name: 'id', type: 'bigint', qualifier: 'r' },
      { name: 'right_only', type: 'integer', qualifier: 'r' },
    ],
    { type: 'INNER JOIN', natural: true },
  );
  assert.deepEqual(natural?.names, ['id']);
  assert.deepEqual(natural?.project([1, 2, 1n, 3]), [1, 1n, 2, 3]);

  assert.equal(namedJoinColumns(
    [{ name: 'a', type: 'integer' }],
    [{ name: 'b', type: 'integer' }],
    { type: 'INNER JOIN', natural: true },
  ), undefined);
  assert.throws(() => namedJoinColumns(
    left,
    right,
    { type: 'INNER JOIN', using: [{ name: 'id' }, { name: 'ID' }] },
  ), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Duplicate column in JOIN USING',
  });
  assert.throws(() => namedJoinColumns(
    [{ name: 'id', type: 'integer' }],
    [{ name: 'id', type: 'variant' }],
    { type: 'INNER JOIN', using: [{ name: 'id' }] },
  ), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Values are not comparable: integer, variant',
  });
});
