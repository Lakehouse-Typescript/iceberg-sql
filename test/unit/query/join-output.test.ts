import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Join } from '../../../src/parser/ast.ts';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import { namedJoinColumns } from '../../../src/query/join/join-output.ts';
import { joinRelations } from '../../../src/query/join/join-relation.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';

const left: readonly ScopeColumn[] = [
  { name: 'id', type: 'integer', qualifier: 'l', nullable: false },
  { name: 'left_value', type: 'string', qualifier: 'l' },
];
const right: readonly ScopeColumn[] = [
  { name: 'id', type: 'integer', qualifier: 'r', nullable: false },
  { name: 'right_value', type: 'string', qualifier: 'r' },
];

test('projects required columns and named keys for semi, left, and right joins', async () => {
  const using: Join = { type: 'INNER JOIN', using: [{ name: 'id' }] };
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

  const leftRows: Relation = {
    columns: left,
    plan: { operator: 'Values' },
    async *rows() {
      yield [7, 'left'];
    },
  };
  const rightRows: Relation = {
    columns: right,
    plan: { operator: 'Values' },
    async *rows() {
      yield [7, 'right'];
    },
  };
  const leftKey = left[0];
  assert(leftKey);
  const required = new Set([leftKey]);
  const projected = joinRelations(
    leftRows, rightRows, 'INNER JOIN', [], [], undefined, required,
  );
  assert.deepEqual(await Array.fromAsync(projected.rows()), [[7]]);

  const semiJoin = joinRelations(
    leftRows, rightRows, 'SEMI JOIN', [], [],
  );
  assert.deepEqual(await Array.fromAsync(semiJoin.rows()), [[7, 'left']]);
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

  const nullableFull = namedJoinColumns(
    [{
      name: 'score', type: 'double', qualifier: 'l', nullable: false,
      icebergType: 'float',
    }],
    [{
      name: 'score', type: 'double', qualifier: 'r', nullable: true,
      icebergType: 'double',
    }],
    { type: 'FULL JOIN', using: [{ name: 'score' }] },
  );
  assert.equal(nullableFull?.columns[0]?.nullable, true);
  assert.equal(nullableFull?.columns[0]?.icebergType, 'double');
  assert.deepEqual(nullableFull?.project([null, 1.5]), [1.5, null, 1.5]);

  const promotedInteger = namedJoinColumns(
    [{
      name: 'id', type: 'integer', qualifier: 'l', icebergType: 'int',
    }],
    [{
      name: 'id', type: 'bigint', qualifier: 'r', icebergType: 'long',
    }],
    { type: 'FULL JOIN', using: [{ name: 'id' }] },
  );
  assert.equal(promotedInteger?.columns[0]?.type, 'bigint');
  assert.equal(promotedInteger?.columns[0]?.icebergType, 'long');

  const preciseTimestamp = namedJoinColumns(
    [{
      name: 't', type: 'timestamp', qualifier: 'l',
      icebergType: 'timestamp_ns',
    }],
    [{
      name: 't', type: 'timestamp', qualifier: 'r', icebergType: 'timestamp',
    }],
    { type: 'FULL JOIN', using: [{ name: 't' }] },
  );
  assert.equal(preciseTimestamp?.columns[0]?.icebergType, 'timestamp_ns');

  const requiredFull = namedJoinColumns(
    [
      { name: 'score', type: 'double', qualifier: 'l', nullable: false },
    ],
    [
      { name: 'score', type: 'double', qualifier: 'r', nullable: false },
    ],
    { type: 'FULL JOIN', using: [{ name: 'score' }] },
  );
  assert.equal(requiredFull?.columns[0]?.nullable, false);

  const unspecifiedFull = namedJoinColumns(
    [{ name: 'score', type: 'double', qualifier: 'l' }],
    [{ name: 'score', type: 'double', qualifier: 'r' }],
    { type: 'FULL JOIN', using: [{ name: 'score' }] },
  );
  assert.equal(unspecifiedFull?.columns[0]?.nullable, undefined);

  const scaleCases: readonly [
    string | undefined,
    string | undefined,
    string,
  ][] = [
    [undefined, 'decimal(12,5)', 'decimal(38,5)'],
    ['decimal(12,2)', undefined, 'decimal(38,2)'],
  ];
  for (const [leftScale, rightScale, expected] of scaleCases) {
    const leftColumn: ScopeColumn = {
      name: 'amount', type: 'decimal', qualifier: 'l',
      ...(leftScale && { icebergType: leftScale }),
    };
    const rightColumn: ScopeColumn = {
      name: 'amount', type: 'decimal', qualifier: 'r',
      ...(rightScale && { icebergType: rightScale }),
    };
    assert.equal(namedJoinColumns(
      [leftColumn],
      [rightColumn],
      { type: 'FULL JOIN', using: [{ name: 'amount' }] },
    )?.columns[0]?.icebergType, expected);
  }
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
  assert.equal(namedJoinColumns(
    [{ name: 'id', type: 'integer', qualifiedOnly: true }],
    [{ name: 'id', type: 'integer', qualifiedOnly: true }],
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
  assert.throws(() => namedJoinColumns(
    [{ name: 'id', type: 'string' }],
    [{ name: 'id', type: 'integer' }],
    { type: 'INNER JOIN', using: [{ name: 'id' }] },
  ), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Values are not comparable: string, integer',
  });
  assert.throws(() => namedJoinColumns(
    [{ name: 'id', type: 'integer' }],
    [{ name: 'id', type: 'string' }],
    { type: 'INNER JOIN', using: [{ name: 'id' }] },
  ), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Values are not comparable: integer, string',
  });
});
