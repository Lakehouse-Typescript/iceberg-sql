import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqlSession, memorySource } from '../../../src/index.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import { joinRelations } from '../../../src/query/join/join-relation.ts';
import type { Expr } from '../../../src/parser/ast.ts';

function source(name: string, keys: readonly (number | bigint | null)[]) {
  const columns: Relation['columns'] = [{
    name: 'id', qualifier: name,
    type: keys.some((key) => typeof key === 'bigint') ? 'bigint' : 'integer',
  }];
  const result: Relation = {
    columns,
    plan: { operator: 'Scan' },
    async *rows() {
      for (const key of keys) {
        yield [key];
      }
    },
    async *columnBatches() {
      yield {
        rowCount: keys.length,
        vectors: [{ get: (row) => keys[row] ?? null }],
      };
    },
  };
  return result;
}

const equality: Expr = {
  type: 'binary', op: '=',
  left: { type: 'ref', name: 'id', table: { name: 'a' } },
  right: { type: 'ref', name: 'id', table: { name: 'b' } },
};

test('counts equijoins with duplicate, null and large integer keys', async () => {
  for (const keys of [
    [1, 1, 2, null],
    [1n, 1n, 9007199254740993n, null],
    [],
  ]) {
    const joined = joinRelations(
      source('a', keys), source('b', keys), 'INNER JOIN', [equality], [],
    );
    assert(joined.countRows);
    const signal = new AbortController().signal;
    const rows = await Array.fromAsync(joined.rows(signal));
    assert.equal(await joined.countRows(signal), BigInt(rows.length));
  }
});

test('keeps residual filters and outer joins on the full join path', async () => {
  const a = source('a', [1, 2]);
  const b = source('b', [1, 3]);
  const joined = joinRelations(a, b, 'LEFT JOIN', [equality], []);
  assert.equal(joined.countRows, undefined);
  const session = new SqlSession()
    .register('a', memorySource([{ name: 'id', type: 'integer' }], [[1], [2]]))
    .register('b', memorySource([{ name: 'id', type: 'integer' }], [[1], [2]]));
  const result = await session.query(
    'SELECT COUNT(*) FROM a JOIN b ON a.id = b.id WHERE a.id > 1',
  );
  assert.deepEqual(result.rows, [[1n]]);
});

test('aborts an equijoin count even when the inputs are empty', async () => {
  const joined = joinRelations(
    source('a', []), source('b', []), 'INNER JOIN', [equality], [],
  );
  assert(joined.countRows);
  const controller = new AbortController();
  controller.abort(new Error('Stopped'));
  await assert.rejects(joined.countRows(controller.signal), /Stopped/);
});
