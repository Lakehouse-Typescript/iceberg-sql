import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSql } from '../../../src/parser/parse.ts';
import { selectRelation } from '../../../src/query/select/select.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import { decimal } from '../../../src/values/values.ts';
import type { SqlRow } from '../../../src/values/values.ts';

const rows: readonly SqlRow[] = [
  [1, decimal('3.00'), 'a'],
  [2, null, 'b'],
  [3, decimal('-12.50'), 'c'],
  [4, decimal('3.00'), 'd'],
  [5, decimal('9007199254740993.00'), 'e'],
  [6, decimal('9007199254740992.99'), 'f'],
];

function source(columnar: boolean): Relation {
  const columns: Relation['columns'] = [
    { name: 'id', qualifier: 't', type: 'integer' },
    {
      name: 'price', qualifier: 't', type: 'decimal',
      icebergType: 'decimal(22,2)',
    },
    { name: 'label', qualifier: 't', type: 'string' },
  ];
  return {
    columns,
    plan: { operator: 'Scan' },
    exposesDecimalCoefficients: columnar,
    async *rows() {
      yield* rows;
    },
    ...(columnar && {
      async *columnBatches() {
        for (const batch of [rows.slice(0, 3), rows.slice(3)]) {
          yield {
            rowCount: batch.length,
            vectors: columns.map((_, column) => ({
              get(index: number) {
                return batch[index]?.[column] ?? null;
              },
              ...(column === 1 && {
                decimalCoefficient(index: number) {
                  const value = batch[index]?.[column];
                  return value && typeof value === 'object' &&
                      value.kind === 'decimal'
                    ? value.coefficient
                    : null;
                },
              }),
            })),
          };
        }
      },
    }),
  };
}

function query(sql: string, input: Relation) {
  const statement = parseSql(sql);
  if (statement.type !== 'select') {
    throw new Error('Expected SELECT');
  }
  return selectRelation(
    statement, { source: input, residual: [] }, [], new Map(), true, 100_000,
  );
}

test('column top-N matches row ordering for nulls, ties and exact decimals', async () => {
  for (const sql of [
    'SELECT id, price, label FROM t ORDER BY price DESC, id LIMIT 4',
    'SELECT label FROM t ORDER BY price ASC NULLS LAST, id DESC ' +
      'LIMIT 4 OFFSET 1',
    'SELECT price AS p, id FROM t ORDER BY p DESC NULLS FIRST LIMIT 6',
    'SELECT id FROM t ORDER BY price DESC LIMIT 2 OFFSET 2',
    'SELECT id, id FROM t ORDER BY id DESC LIMIT 3',
    'SELECT CURRENT_DATE, id FROM t ORDER BY id LIMIT 2',
    'SELECT id FROM t ORDER BY CURRENT_DATE, id LIMIT 2',
    'SELECT id FROM t ORDER BY id LIMIT 0',
    'SELECT id + 1 FROM t ORDER BY price DESC LIMIT 3',
  ]) {
    const signal = new AbortController().signal;
    const expected = await Array.fromAsync(
      query(sql, source(false)).rows(signal),
    );
    const actual = await Array.fromAsync(
      query(sql, source(true)).rows(signal),
    );
    assert.deepEqual(actual, expected, sql);
  }
});

test('column top-N stops when the query is aborted', async () => {
  const controller = new AbortController();
  controller.abort(new Error('Stopped'));
  await assert.rejects(
    Array.fromAsync(
      query('SELECT id FROM t ORDER BY price LIMIT 2', source(true))
        .rows(controller.signal),
    ),
    /Stopped/,
  );
});

test('column top-N preserves duplicate names expanded by star', async () => {
  function duplicateNames(columnar: boolean): Relation {
    const input = source(columnar);
    return {
      ...input,
      columns: input.columns.map((column, index) =>
        index ? { ...column, name: 'duplicate' } : column,
      ),
    };
  }
  const sql = 'SELECT * FROM t ORDER BY id DESC LIMIT 3';
  const signal = new AbortController().signal;
  const expected = await Array.fromAsync(
    query(sql, duplicateNames(false)).rows(signal),
  );
  const actual = await Array.fromAsync(
    query(sql, duplicateNames(true)).rows(signal),
  );
  assert.deepEqual(actual, expected);
});

test('column top-N reads the projected payload only for admitted rows', async () => {
  const reads: number[] = [];
  const input: Relation = {
    columns: [
      { name: 'id', qualifier: 't', type: 'integer' },
      { name: 'label', qualifier: 't', type: 'string' },
    ],
    plan: { operator: 'Scan' },
    rows() { throw new Error('Unexpected row scan'); },
    async *columnBatches() {
      yield {
        rowCount: 5,
        vectors: [
          { get: (index: number) => index },
          { get(index: number) { reads.push(index); return String(index); } },
        ],
      };
    },
  };
  const result = query('SELECT label FROM t ORDER BY id LIMIT 2', input);
  assert.deepEqual(await Array.fromAsync(result.rows()), [['0'], ['1']]);
  assert.deepEqual(reads, [0, 1]);
});
