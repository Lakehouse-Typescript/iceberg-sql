import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSql } from '../../../src/parser/parse.ts';
import { selectRelation } from '../../../src/query/select/select.ts';
import type {
  PlanStep,
  Relation,
  RowBatch,
} from '../../../src/query-plan/plan.ts';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import type { SqlRow } from '../../../src/values/values.ts';
import { loadPartitionProgram } from '../../helpers/fixture-values.ts';

function statement(sql: string) {
  const parsed = parseSql(sql);
  if (parsed.type !== 'select') {
    throw new Error('Expected a SELECT statement');
  }
  return parsed;
}

async function* rowStream(
  ...rows: SqlRow[]
): AsyncGenerator<SqlRow, void, unknown> {
  yield* rows;
}

function rowBatches(
  ...rows: SqlRow[]
): AsyncIterable<RowBatch, unknown, unknown> {
  return (async function* (): AsyncGenerator<RowBatch, void, unknown> {
    yield rows;
  })();
}

function relation(overrides: Partial<Relation> = {}): Relation {
  const columns: readonly ScopeColumn[] = [
    { name: 'id', qualifier: 't', type: 'integer' },
  ];
  return {
    columns,
    plan: { operator: 'Scan' },
    rows: () => rowStream([3], [1], [2]),
    ...overrides,
  };
}

function select(sql: string, source: Relation): Relation {
  return selectRelation(
    statement(sql), { source, residual: [] }, [], new Map(), true, 100_000,
  );
}

test('uses partitioned top-N output and falls back to source rows or batches', async () => {
  const partitioned = relation({
    columns: [{
      name: 'id', qualifier: 't', type: 'integer', icebergType: 'int',
    }],
    async runColumnPartitions<T>(
      program: URL,
      input: unknown,
      _signal?: AbortSignal,
      profileSteps?: readonly PlanStep[],
    ): Promise<readonly T[] | undefined> {
      assert.deepEqual(profileSteps?.map(({ operator }) => operator), [
        'Project',
      ]);
      const run = await loadPartitionProgram<T>(program);
      async function* batches() {
        yield { rowCount: 3, columns: { id: [3, 1, 2] } };
      }
      return [await run(batches(), input)];
    },
  });
  assert.deepEqual(
    await Array.fromAsync(
      select('SELECT id FROM t ORDER BY id LIMIT 2', partitioned).rows(),
    ),
    [[1], [2]],
  );

  const batched = relation({
    batches: () => rowBatches([3], [1], [2]),
    async runColumnPartitions<T>(): Promise<readonly T[] | undefined> {
      return undefined;
    },
  });
  assert.deepEqual(
    await Array.fromAsync(
      select('SELECT id FROM t ORDER BY id LIMIT 2', batched).rows(),
    ),
    [[1], [2]],
  );

  const rowOnly = relation({
    async runColumnPartitions<T>(): Promise<readonly T[] | undefined> {
      return undefined;
    },
  });
  assert.deepEqual(
    await Array.fromAsync(
      select('SELECT id FROM t ORDER BY id LIMIT 2', rowOnly).rows(),
    ),
    [[1], [2]],
  );

  const pushedFilter = relation({
    async runColumnPartitions<T>(
      _program: URL,
      _input: unknown,
      _signal?: AbortSignal,
      profileSteps?: readonly PlanStep[],
    ): Promise<readonly T[] | undefined> {
      assert.deepEqual(profileSteps?.map(({ operator }) => operator), [
        'Filter', 'Project',
      ]);
      return undefined;
    },
  });
  const pushedResult = selectRelation(
    statement(
      'SELECT id FROM t WHERE id > 0 ORDER BY id LIMIT 2',
    ),
    { source: pushedFilter, residual: [], wholeWherePushed: true },
    [], new Map(), true, 100_000,
  );
  assert.deepEqual(await Array.fromAsync(pushedResult.rows()), [[1], [2]]);

  assert.deepEqual(
    await Array.fromAsync(
      select('SELECT id FROM t ORDER BY id + 1', relation()).rows(),
    ),
    [[1], [2], [3]],
  );

  let partitionCalls = 0;
  const signaled = relation({
    async runColumnPartitions<T>(): Promise<readonly T[] | undefined> {
      partitionCalls++;
      return undefined;
    },
  });
  const signal = new AbortController().signal;
  assert.deepEqual(
    await Array.fromAsync(
      select('SELECT id FROM t ORDER BY id LIMIT 2', signaled)
        .rows(signal),
    ),
    [[1], [2]],
  );
  assert.equal(partitionCalls, 0);
});

test('applies LIMIT and OFFSET to count-only scans', async () => {
  let countCalls = 0;
  const source = relation({ columns: [] });
  const input = {
    source,
    residual: [],
    async countRows() {
      countCalls++;
      return 7n;
    },
  };

  const limitedRows = selectRelation(
    statement('SELECT COUNT(*) FROM t LIMIT 2'), input, [], new Map(), true,
    100_000,
  );
  assert.equal(limitedRows.estimatedRows, 1);
  assert.deepEqual(await Array.fromAsync(limitedRows.rows()), [[7n]]);
  assert.equal(countCalls, 1);
  const offsetRows = selectRelation(
    statement('SELECT COUNT(*) FROM t OFFSET 1'), input, [], new Map(), true,
    100_000,
  );
  assert.equal(offsetRows.estimatedRows, 0);
  assert.deepEqual(await Array.fromAsync(offsetRows.rows()), []);
  assert.equal(countCalls, 1);
});

test('filtered top-N reads only admitted payloads and reuses computed aliases', async () => {
  const query = statement(
    'SELECT payload, id + 1 AS k FROM t WHERE flag = 1 ORDER BY k LIMIT 2',
  );
  assert(query.where);
  const reads: number[] = [];
  const keys: number[] = [];
  const input = relation({
    columns: [
      { name: 'id', type: 'integer' },
      { name: 'payload', type: 'string' },
      { name: 'flag', type: 'integer' },
    ],
    rows() { throw new Error('Unexpected row scan'); },
    async *columnBatches(_signal, _filters, topN) {
      assert.equal(topN, undefined);
      yield {
        rowCount: 5,
        vectors: [
          { get(i) { keys.push(i); return i; } },
          { get(i) { reads.push(i); return 'p' + i; } },
          { get: i => i === 0 ? 0 : 1 },
        ],
      };
    },
  });
  const result = selectRelation(
    query,
    { source: input, residual: [query.where] },
    [],
    new Map(),
    true,
    100_000,
  );
  assert.deepEqual(
    await Array.fromAsync(result.rows()),
    [['p1', 2], ['p2', 3]],
  );
  assert.deepEqual(keys, [1, 2, 3, 4]);
  assert.deepEqual(reads, [1, 2]);
});

test('full column sort preserves ties across batches and skips unused fields', async () => {
  const input = relation({
    columns: [
      { name: 'id', type: 'integer' },
      { name: 'score', type: 'integer' },
      { name: 'unused', type: 'string' },
    ],
    rows() { throw new Error('Unexpected row scan'); },
    async *columnBatches() {
      for (const start of [0, 3]) {
        yield {
          rowCount: 3,
          vectors: [
            { get: i => start + i },
            { get: i => [3, null, 1][i] ?? null },
            { get() { throw new Error('Unused vector'); } },
          ],
        };
      }
    },
  });
  const result = select(
    'SELECT id + 10 FROM t ORDER BY score + 1 ASC NULLS LAST', input,
  );
  assert.deepEqual(await Array.fromAsync(result.rows()),
    [[12], [15], [10], [13], [11], [14]]);
});

test('column DISTINCT removes duplicates before sorting and paging', async () => {
  const input = relation({
    rows() { throw new Error('Unexpected row scan'); },
    async *columnBatches() {
      for (const values of [[1, 1, null], [3, 2, 3]]) {
        yield {
          rowCount: values.length,
          vectors: [{ get: (i) => values[i] ?? null }],
        };
      }
    },
  });
  const sql = 'SELECT DISTINCT id + 1 AS k FROM t ORDER BY ';
  const page = select(sql + 'k DESC NULLS LAST LIMIT 2 OFFSET 1', input);
  assert.deepEqual(await Array.fromAsync(page.rows()), [[3], [2]]);
  const full = select(sql + 'id + 1 ASC NULLS LAST', input);
  assert.deepEqual(await Array.fromAsync(full.rows()), [[2], [3], [4], [null]]);
});
