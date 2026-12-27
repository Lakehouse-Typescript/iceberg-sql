import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Expr } from '../../../src/parser/ast.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import {
  compileJoinColumnKey,
  estimateJoin,
  filterForKeys,
  joinKey,
  joinKeyGroups,
  keysFor,
} from '../../../src/query/join/join-keys.ts';
import { decimal, rowKey } from '../../../src/values/values.ts';

test('builds composite join keys after type coercion', () => {
  assert.equal(
    joinKey([1, 2], [0, 1], ['bigint', 'bigint']),
    rowKey([1n, 2n]),
  );
  assert.equal(joinKey([1, null], [0, 1], ['integer', 'integer']), null);
  assert.equal(joinKey([1, null], [0, 1]), null);
  assert.equal(joinKey([1, 2, 3], [0, 1, 2]), rowKey([1, 2, 3]));
});

test('recognizes reversed join keys and ignores unknown key types', () => {
  const left: Relation = {
    columns: [{ name: 'left_id', qualifier: 'l', type: 'integer' }],
    estimatedRows: 10,
    plan: { operator: 'Scan' },
    async *rows() {},
  };
  const right: Relation = {
    columns: [{ name: 'right_id', qualifier: 'r', type: 'bigint' }],
    estimatedRows: 20,
    plan: { operator: 'Scan' },
    async *rows() {},
  };
  const reversed: Expr = {
    type: 'binary',
    op: '=',
    left: { type: 'ref', name: 'right_id', table: { name: 'r' } },
    right: { type: 'ref', name: 'left_id', table: { name: 'l' } },
  };
  assert.deepEqual(keysFor(left, right, [reversed]), [[0, 0]]);

  const unknownLeft: Relation = {
    ...left,
    columns: [{ name: 'left_id', qualifier: 'l', type: 'unknown' }],
  };
  assert.deepEqual(keysFor(unknownLeft, right, [reversed]), []);
  assert.equal(estimateJoin({
    ...left,
    columns: [{
      name: 'left_id', qualifier: 'l', type: 'integer', distinctValues: 0,
    }],
  }, right, [[0, 0]]), 0);
});

test('avoids join estimates and runtime filters for unsupported key shapes', () => {
  assert.equal(joinKeyGroups(
    { distinctValues: 0 },
    { distinctValues: 1 },
    10,
    10,
  ), 0);

  const probe: Relation = {
    columns: [{ name: 'label', type: 'string' }],
    plan: { operator: 'Scan' },
    async *rows() {},
  };
  assert.equal(filterForKeys(probe, 0, new Set([1])), undefined);
});

test('compiled composite keys match row keys without boxing decimals', () => {
  const input: Relation = {
    columns: [
      { name: 'id', type: 'bigint' },
      { name: 'amount', type: 'decimal', icebergType: 'decimal(24,3)' },
      { name: 'country', type: 'string' },
    ],
    exposesDecimalCoefficients: true,
    plan: { operator: 'Scan' },
    rows() { throw new Error('Unexpected row scan'); },
  };
  const read = compileJoinColumnKey(input, [2, 1, 0]);
  const vectors = [
    { get: () => 7n },
    {
      get: (): never => { throw new Error('Unexpected decimal object'); },
      decimalCoefficient: (i: number) => i === 0 ? -12300n : null,
    },
    { get: () => 'A:λ' },
  ];
  assert.equal(read(vectors, 0), rowKey(['A:λ', decimal('-12.30'), 7n]));
  assert.equal(read(vectors, 1), null);
  const safe = compileJoinColumnKey(input,
    [2, 1, 0], undefined, [false, true, false]);
  const [left, , right] = vectors;
  assert(left && right);
  assert.equal(safe([left, { get: () => null }, right], 1),
    rowKey(['A:λ', null, 7n]));
});
