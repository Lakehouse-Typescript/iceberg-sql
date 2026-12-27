import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import type { Expr, From } from '../../../src/parser/ast.ts';
import {
  localFilters,
  localScanConditions,
  scanConditions,
} from '../../../src/query/join/join-predicates.ts';
import type {
  PredicateCandidate,
} from '../../../src/query/join/join-predicates.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import type { SqlRow, SqlValue } from '../../../src/values/values.ts';

function ref(name: string, table?: string): Expr {
  return {
    type: 'ref',
    name,
    ...(table && { table: { name: table } }),
  };
}

function integer(value: number): Expr {
  return { type: 'integer', value: String(value) };
}

function compare(left: Expr, right: Expr): Expr {
  return { type: 'binary', op: '=', left, right };
}

function binary(op: 'AND' | 'OR', left: Expr, right: Expr): Expr {
  return { type: 'binary', op, left, right };
}

const columnA: ScopeColumn = {
  name: 'id', type: 'integer', qualifier: 'a',
};
const columnB: ScopeColumn = {
  name: 'id', type: 'integer', qualifier: 'b',
};
const columns: readonly ScopeColumn[] = [columnA, columnB];

function from(name: string, join?: From['join']): From {
  return {
    type: 'table', name: { name }, ...(join && { join }),
  };
}

test('projects safe conjuncts while preserving disjunctions', () => {
  const left = compare(ref('id', 'a'), integer(1));
  const right = compare(ref('id', 'b'), integer(2));
  const nestedOr = binary(
    'OR',
    compare(ref('id', 'a'), integer(6)),
    compare(ref('id', 'a'), integer(7)),
  );
  const candidates: PredicateCandidate[] = [
    { expression: binary('AND', left, right) },
    {
      expression: binary(
        'OR',
        compare(ref('id', 'a'), integer(3)),
        compare(ref('id', 'a'), integer(4)),
      ),
    },
    {
      expression: binary(
        'OR', left,
        compare(ref('id', 'b'), integer(5)),
      ),
    },
    { expression: binary('AND', nestedOr, right) },
  ];
  const projected = localScanConditions(
    candidates,
    [columnA],
    columns,
  );

  assert.deepEqual(projected.map(({ expression }) => expression), [
    left,
    candidates[1]?.expression,
    nestedOr,
  ]);
  assert.deepEqual(
    localScanConditions(
      [{ expression: compare(ref('id'), integer(1)) }],
      [columnA],
      [columnA],
      new Set(['id']),
    ),
    [],
  );
});

test('keeps WHERE predicates off nullable join inputs', () => {
  const on = compare(ref('id', 'a'), ref('id', 'b'));
  const where: PredicateCandidate = {
    expression: compare(ref('id', 'a'), integer(1)),
    whereIndex: 0,
  };
  const filters = scanConditions([
    from('left'),
    from('right', { type: 'LEFT JOIN', on }),
  ], [where]);

  assert.deepEqual(filters, [
    [where],
    [{ expression: on, whereIndex: undefined }],
  ]);
});

test('filters rows cooperatively when a caller supplies a signal', async () => {
  const input: Relation = {
    columns: [{ name: 'id', type: 'integer' }],
    estimatedRows: 1_025,
    plan: { operator: 'Scan' },
    async *rows() {
      for (let index = 0; index < 1_025; index++) {
        yield [index];
      }
    },
  };
  const filtered = localFilters(
    input,
    [{ expression: {
      type: 'binary',
      op: '>',
      left: ref('id'),
      right: integer(1_023),
    } }],
    [],
  );
  const output: SqlRow[] = [];
  for await (const row of filtered.rows(new AbortController().signal)) {
    output.push(row);
  }

  assert.deepEqual(output, [[1_024]]);
});

test('join filters preserve column batches and select matching positions', async () => {
  const input: Relation = {
    columns: [columnA],
    plan: { operator: 'Scan' },
    rows() { throw new Error('unexpected row scan'); },
    async *columnBatches() {
      yield { rowCount: 4,
        vectors: [{ get: index => [null, 2, 1, 2][index] ?? null }] };
    },
  };
  const filtered = localFilters(input,
    [{ expression: compare(ref('id', 'a'), integer(2)) }], []);
  assert.ok(filtered.columnBatches);
  const output: SqlValue[] = [];
  for await (const batch of filtered.columnBatches()) {
    for (let i = 0; i < batch.rowCount; i++) {
      const vector = batch.vectors[0];
      assert(vector);
      output.push(vector.get(i));
    }
  }
  assert.deepEqual(output, [2, 2]);
});
