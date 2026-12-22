import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Expr } from '../../../src/parser/ast.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import { joinRelations } from '../../../src/query/join/join-relation.ts';
import { resolveLimits, SqlLimitError } from '../../../src/runtime/limits.ts';
import { executionSignal } from '../../../src/runtime/working-memory.ts';
import type { SqlRow } from '../../../src/values/values.ts';

const equality: Expr = {
  type: 'binary', op: '=',
  left: { type: 'ref', name: 'lk' },
  right: { type: 'ref', name: 'rk' },
};

function source(name: string, data: readonly SqlRow[], batched: boolean) {
  let reads = 0;
  const relation: Relation = {
    columns: [{ name, type: 'integer' }],
    plan: { operator: 'Scan' },
    estimatedRows: data.length,
    async *rows() {
      reads++;
      yield* data;
    },
    ...(batched && {
      async *batches() {
        reads++;
        yield data;
      },
    }),
  };
  return { relation, reads: () => reads };
}

function sorted(rows: readonly SqlRow[]) {
  return rows.map((row) => JSON.stringify(row)).sort();
}

test('automatic spill continues a single build scan and preserves outer rows', async () => {
  const left = Array.from({ length: 900 }, (_, i) => [i % 19 === 0 ? null : i]);
  const right = Array.from({ length: 900 }, (_, i) => [
    i % 17 === 0 ? null : i,
  ]);
  for (const batched of [false, true]) {
    const l = source('lk', left, batched);
    const r = source('rk', right, batched);
    const relation = joinRelations(
      l.relation, r.relation, 'FULL JOIN', [equality], [],
    );
    const expected = await Array.fromAsync(relation.rows());
    const signal = executionSignal(undefined, {
      ...resolveLimits(undefined), maxWorkingMemoryBytes: 32 * 1024,
    });
    const actual = await Array.fromAsync(relation.rows(signal));
    assert.deepEqual(sorted(actual), sorted(expected));
    assert.equal(l.reads(), 2);
    assert.equal(r.reads(), 2);
    const bounded = executionSignal(undefined, resolveLimits({
      maxWorkingMemoryBytes: 32 * 1024,
    }));
    await assert.rejects(
      Array.fromAsync(relation.rows(bounded)), SqlLimitError,
    );
  }
});
