import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import type {
  SelectFromStatement, SelectStatement,
} from '../../../src/parser/ast.ts';
import { prepareSubqueries } from '../../../src/query/subquery/subquery.ts';
import type { SubqueryPlanner } from '../../../src/query/subquery/subquery.ts';
import type { Relation, RowBatch } from '../../../src/query-plan/plan.ts';
import type { SqlRow } from '../../../src/values/values.ts';

const outerColumns: readonly ScopeColumn[] = [
  { name: 'id', qualifier: 'o', type: 'integer' },
];
const innerColumns: readonly ScopeColumn[] = [
  { name: 'id', qualifier: 'i', type: 'integer', distinctValues: 100_000 },
];

function statement(sql: string): SelectFromStatement {
  const parsed = parseSql(sql);
  if (parsed.type !== 'select') {
    throw new Error('Expected a SELECT statement');
  }
  return parsed;
}

async function* batches(
  rows: readonly SqlRow[],
): AsyncGenerator<RowBatch<SqlRow>, void, unknown> {
  yield rows;
}

async function* rows(
  values: readonly SqlRow[],
): AsyncGenerator<SqlRow, void, unknown> {
  yield* values;
}

function relation(
  columns: readonly ScopeColumn[],
  overrides: Partial<Relation> = {},
): Relation {
  return {
    columns,
    estimatedRows: 8_000,
    plan: { operator: 'Test' },
    rows: () => rows([]),
    ...overrides,
  };
}

function planner(): SubqueryPlanner {
  return {
    schema: () => innerColumns,
    plan(query: SelectStatement) {
      const width = query.type === 'select' ? query.columns.length : 1;
      const output = Array.from(
        { length: width },
        (_item, index): ScopeColumn => ({
          name: `value_${index}`,
          type: 'integer',
        }),
      );
      return relation(output, { rows: () => rows([[1, 1], [2, 2]]) });
    },
  };
}

function prepare(
  sql: string,
  source: Relation,
) {
  return prepareSubqueries(
    statement(sql),
    source,
    [],
    planner,
    () => false,
  );
}

async function consumeBatches(source: Relation): Promise<SqlRow[]> {
  const read = source.batches;
  if (!read) {
    throw new Error('Expected source batches');
  }
  const output: SqlRow[] = [];
  for await (const batch of read.call(source)) {
    for await (const row of batch) {
      output.push(row);
    }
  }
  return output;
}

async function consumeRows(source: Relation): Promise<SqlRow[]> {
  const output: SqlRow[] = [];
  for await (const row of source.rows()) {
    output.push(row);
  }
  return output;
}

test('returns the original source when the statement has no subqueries', () => {
  const source = relation(outerColumns);
  const result = prepare('SELECT o.id FROM outer_table o', source);
  assert.equal(result.source, source);
  assert.equal(result.subqueries.size, 0);
});

test('buffers grouped outer batches before binding correlated membership', async () => {
  const sql = 'SELECT COUNT(*) FROM outer_table o WHERE o.id IN (' +
    'SELECT i.id FROM inner_table i WHERE i.id = o.id)';
  let reads = 0;
  const source = relation(outerColumns, {
    supportsRuntimeFilter: true,
    batches() {
      reads++;
      return batches([[1], [2]]);
    },
    rows: () => rows([[1], [2]]),
  });
  const prepared = prepare(sql, source);
  assert.notEqual(prepared.source, source);
  assert.deepEqual(await consumeBatches(prepared.source), [[1], [2]]);
  assert.equal(reads, 1);

  const subquery = Array.from(prepared.subqueries.values())[0];
  assert(subquery);
  const context = {
    columns: outerColumns,
    parameters: [],
    subqueries: prepared.subqueries,
  };
  assert.equal(await subquery.prepare([1], context), true);
  assert.equal(await subquery.prepare([3], context), false);
});

test('pushes integer membership keys before reading the source', async () => {
  const sql = 'SELECT o.id IN (SELECT i.id FROM inner_table i) ' +
    'FROM outer_table o WHERE o.id IN (SELECT i.id FROM inner_table i)';
  let pushed:
    | readonly { column: number; values: readonly (number | bigint)[] }[]
    | undefined;
  const source = relation(outerColumns, {
    supportsRuntimeFilter: true,
    batches(_signal, filters) {
      pushed = filters;
      return batches([[1], [2]]);
    },
  });
  const prepared = prepare(sql, source);
  assert.deepEqual(await consumeBatches(prepared.source), [[1], [2]]);
  assert.deepEqual(pushed, [{ column: 0, values: [1, 2] }]);

  const subquery = Array.from(prepared.subqueries.values())[0];
  assert(subquery);
  const context = {
    columns: outerColumns,
    parameters: [],
    subqueries: prepared.subqueries,
  };
  const row: SqlRow = [1];
  assert.equal(await subquery.prepare(row, context), true);
  assert.equal(await subquery.prepare(row, context), true);
  assert.equal(subquery.compile(context)([2]), true);
  assert.equal(subquery.compile(context)([3]), false);
});

test('binds before reading a non-aggregating correlated source', async () => {
  const sql = 'SELECT o.id IN (SELECT i.id FROM inner_table i ' +
    'WHERE i.id = o.id) FROM outer_table o';
  let bindingVisibleAtRead = false;
  const source = relation(outerColumns, {
    batches() {
      return (async function* () {
        bindingVisibleAtRead = true;
        yield [[1], [2]];
      })();
    },
  });
  const prepared = prepare(sql, source);
  assert.deepEqual(await consumeBatches(prepared.source), [[1], [2]]);
  assert.equal(bindingVisibleAtRead, true);
});

test('buffers correlated rows for aggregate consumers without batch support', async () => {
  const sql = 'SELECT COUNT(*) FROM outer_table o WHERE o.id IN (' +
    'SELECT i.id FROM inner_table i WHERE i.id = o.id)';
  let reads = 0;
  const source = relation(outerColumns, {
    rows() {
      reads++;
      return rows([[1], [2]]);
    },
  });
  const prepared = prepare(sql, source);
  assert.deepEqual(await consumeRows(prepared.source), [[1], [2]]);
  assert.equal(reads, 1);
});

test('flushes a full correlated outer-row buffer and keeps the final rows', async () => {
  const sql = 'SELECT COUNT(*) FROM outer_table o WHERE o.id IN (' +
    'SELECT i.id FROM inner_table i WHERE i.id = o.id)';
  const input = Array.from({ length: 131_073 }, (_item, index) => [index]);
  const source = relation(outerColumns, {
    batches: () => batches(input),
    rows: () => rows(input),
  });
  const prepared = prepare(sql, source);
  const result = await consumeBatches(prepared.source);
  assert.equal(result.length, input.length);
  assert.deepEqual(result[0], [0]);
  assert.deepEqual(result.at(-1), [131_072]);
});
