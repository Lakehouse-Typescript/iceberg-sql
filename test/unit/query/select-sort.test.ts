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
