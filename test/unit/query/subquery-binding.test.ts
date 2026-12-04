import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import { resolveLimits } from '../../../src/runtime/limits.ts';
import { executionSignal } from '../../../src/runtime/working-memory.ts';
import type {
  ComparisonOp,
  SelectFromStatement,
  SelectStatement,
} from '../../../src/parser/ast.ts';
import { bindCorrelated } from '../../../src/query/subquery/subquery-bind.ts';
import type {
  CorrelatedExecution,
} from '../../../src/query/subquery/subquery-bind-types.ts';
import {
  comparisonFor,
} from '../../../src/query/subquery/subquery-bind-candidates.ts';
import { prepareSubqueries } from '../../../src/query/subquery/subquery.ts';
import type { SubqueryPlanner } from '../../../src/query/subquery/subquery.ts';
import {
  uncorrelated,
} from '../../../src/query/subquery/subquery-independent.ts';
import type { Subquery } from '../../../src/query/subquery/subquery-types.ts';
import type { Relation, RowBatch } from '../../../src/query-plan/plan.ts';
import type { SqlRow, SqlValue } from '../../../src/values/values.ts';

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

function bindingExecution(
  innerRows: readonly SqlRow[],
  overrides: Partial<CorrelatedExecution> = {},
  sourceOverrides: Partial<Relation> = {},
): CorrelatedExecution {
  const original = relation(innerColumns, {
    rows: () => rows(innerRows),
    ...sourceOverrides,
  });
  return {
    kind: 'exists',
    keyCount: 1,
    unknownKeys: [false],
    outerKeys: [(row) => row[0] ?? null],
    outerWidth: 1,
    predicate: [],
    project: undefined,
    comparison: undefined,
    comparisonOperator: undefined,
    differing: undefined,
    hasAggregate: false,
    grouped: false,
    emptyGroup: false,
    distinct: false,
    resultWidth: 1,
    limit: Infinity,
    offset: 0,
    havingSlot: undefined,
    restrictedKey: undefined,
    original,
    query: statement('SELECT i.id FROM inner_table i'),
    filters: [],
    plan: () => original,
    ...overrides,
  };
}

test('compares quantified candidates with each supported comparison operator', () => {
  const cases: readonly (readonly [ComparisonOp, number, number, boolean])[] = [
    ['=', 2, 2, true],
    ['!=', 2, 3, true],
    ['<', 2, 3, true],
    ['<=', 2, 2, true],
    ['>', 3, 2, true],
    ['>=', 2, 2, true],
  ];
  for (const [operator, left, right, expected] of cases) {
    assert.equal(comparisonFor(undefined, operator)(left, right), expected);
  }
  assert.equal(comparisonFor(undefined, '<')(null, 2), null);
});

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

async function consumeBatches(
  source: Relation,
  signal?: AbortSignal,
): Promise<SqlRow[]> {
  const read = source.batches;
  if (!read) {
    throw new Error('Expected source batches');
  }
  const output: SqlRow[] = [];
  for await (const batch of read.call(source, signal)) {
    for await (const row of batch) {
      output.push(row);
    }
  }
  return output;
}

async function consumeRows(
  source: Relation,
  signal?: AbortSignal,
): Promise<SqlRow[]> {
  const output: SqlRow[] = [];
  for await (const row of source.rows(signal)) {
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

test('rejects correlated HAVING predicates outside grouping equality', () => {
  const parsed = statement(
    'SELECT o.id IN (SELECT i.id FROM inner_table i GROUP BY i.id ' +
      'HAVING i.id > o.id) FROM outer_table o',
  );
  assert.throws(
    () => prepareSubqueries(
      parsed,
      relation(outerColumns),
      [],
      planner,
      () => false,
    ),
    {
      sqlCode: 'UNSUPPORTED_FEATURE',
      message: /Correlated HAVING must compare a grouping expression/,
    },
  );
});

test('sync evaluation rejects an unprepared async correlated subquery', async () => {
  const prepared = prepare(
    'SELECT o.id IN (SELECT i.id FROM inner_table i WHERE i.id = o.id) ' +
      'FROM outer_table o',
    relation(outerColumns),
  );
  const subquery = Array.from(prepared.subqueries.values())[0];
  assert(subquery);
  const context = {
    columns: outerColumns,
    parameters: [],
    subqueries: prepared.subqueries,
  };
  await subquery.bind?.();
  assert.throws(
    () => subquery.compile(context)([1]),
    {
      sqlCode: 'INTERNAL_ERROR',
      message: 'Async subquery evaluation was not prepared',
    },
  );

  const ordered = prepare(
    'SELECT o.id IN (SELECT i.id FROM inner_table i WHERE i.id = o.id ' +
      'ORDER BY i.id) FROM outer_table o',
    relation(outerColumns),
  );
  assert.equal(ordered.subqueries.size, 1);
});

test('binds uncorrelated scalar, existence, and membership subqueries', async () => {
  function input(
    kind: Subquery['kind'],
    sql = 'SELECT 1',
    comparison?: Subquery['comparison'],
  ): Subquery {
    const query = statement(sql);
    const expression = query.columns[0]?.expr;
    if (!expression) {
      throw new Error('Expected a selected subquery expression');
    }
    return {
      expression,
      statement: query,
      kind,
      ...(comparison !== undefined && { comparison }),
      skipped: false,
    };
  }
  function planned(
    output: readonly SqlRow[],
    type: 'integer' | 'bigint' = 'integer',
  ) {
    return relation(
      [{
        name: 'value', type,
        icebergType: type === 'integer' ? 'int' : 'long',
      }],
      { rows: () => rows(output) },
    );
  }

  const scalar = uncorrelated(
    input('scalar'),
    () => planned([[9]]),
  );
  assert.equal(scalar.type, 'integer');
  assert.equal(scalar.fieldType, 'int');
  assert.equal(await (await scalar.bind())([]), 9);
  const emptyScalar = uncorrelated(
    input('scalar'),
    () => planned([]),
  );
  assert.equal(await (await emptyScalar.bind())([]), null);
  const manyScalar = uncorrelated(
    input('scalar'),
    () => planned([[1], [2]]),
  );
  await assert.rejects(manyScalar.bind(), { sqlCode: 'CARDINALITY_VIOLATION' });
  assert.throws(() => uncorrelated(
    input('IN'),
    () => relation([
      { name: 'first', type: 'integer' },
      { name: 'second', type: 'integer' },
    ]),
    'integer',
  ), { sqlCode: 'INVALID_ARGUMENT' });

  const rewritten: SelectStatement[] = [];
  const existence = uncorrelated(
    input('exists', 'SELECT 1 ORDER BY 1'),
    (query) => {
      rewritten.push(query);
      return planned([[1]]);
    },
  );
  assert.equal(rewritten.length, 2);
  assert.equal(rewritten[1]?.type, 'select');
  if (rewritten[1]?.type === 'select') {
    assert.equal(rewritten[1].orderBy, undefined);
    assert.equal(rewritten[1].distinct, undefined);
  }
  assert.equal(await (await existence.bind())([]), true);
  const absent = uncorrelated(input('exists'), () => planned([]));
  assert.equal(await (await absent.bind())([]), false);

  const membership = uncorrelated(
    input('IN'),
    () => planned([[1], [2], [2], [null]]),
    'integer',
  );
  const contains = await membership.bind();
  assert.deepEqual(membership.integerKeys?.(), [1, 2]);
  assert.deepEqual(membership.membershipValues?.(), [1, 2, 2, null]);
  assert.equal(await contains([2], (row) => row[0] ?? null), true);
  assert.equal(await contains([3], (row) => row[0] ?? null), null);

  const emptyIn = uncorrelated(input('IN'), () => planned([]), 'integer');
  assert.equal(await (await emptyIn.bind())([1], () => 1), false);
  const emptyNotIn = uncorrelated(
    input('NOT IN'), () => planned([]), 'integer',
  );
  assert.equal(await (await emptyNotIn.bind())([1], () => 1), true);
  const bigintMembership = uncorrelated(
    input('IN'),
    () => planned([[1n], [2n]], 'bigint'),
    'bigint',
  );
  await bigintMembership.bind();
  assert.deepEqual(bigintMembership.integerKeys?.(), [1n, 2n]);

  const outOfRange = uncorrelated(
    input('IN'),
    () => planned([[2_147_483_648]]),
    'integer',
  );
  await outOfRange.bind();
  assert.equal(outOfRange.integerKeys?.(), undefined);

  const tooMany = uncorrelated(
    input('IN'),
    () => planned(Array.from({ length: 8_193 }, (_value, index) => [index])),
    'integer',
  );
  await tooMany.bind();
  assert.equal(tooMany.integerKeys?.(), undefined);

  const memoryBoundMembership = uncorrelated(
    input('IN'),
    () => planned([[1], [2]]),
    'integer',
  );
  await memoryBoundMembership.bind(executionSignal(
    new AbortController().signal,
    resolveLimits({ maxWorkingMemoryBytes: 1_000_000 }),
  ));

  async function quantified(
    kind: 'ANY' | 'ALL',
    comparison: NonNullable<Subquery['comparison']>,
    values: readonly SqlRow[],
    probe: SqlValue,
    type: 'integer' | 'bigint' = 'integer',
    operandType: 'integer' | 'bigint' | 'string' = 'integer',
  ): Promise<SqlValue> {
    const resolver = uncorrelated(
      input(kind, 'SELECT 1', comparison),
      () => planned(values, type),
      operandType,
    );
    const evaluate = await resolver.bind();
    return evaluate([], () => probe);
  }

  assert.equal(await quantified('ANY', '<', [[2], [4]], 3), true);
  assert.equal(await quantified('ANY', '<=', [[4]], 4), true);
  assert.equal(await quantified('ANY', '>', [[2]], 3), true);
  assert.equal(await quantified('ANY', '>=', [[2]], 2), true);
  assert.equal(await quantified('ANY', '=', [[2]], 2), true);
  assert.equal(await quantified('ANY', '!=', [[2]], 3), true);
  assert.equal(await quantified('ALL', '<', [[4], [5]], 3), true);
  assert.equal(await quantified('ALL', '<', [[2], [5]], 3), false);
  assert.equal(await quantified('ANY', '<', [[null]], 3), null);
  assert.equal(await quantified('ALL', '<', [[null]], 3), null);
  assert.equal(await quantified('ANY', '<', [], 3), false);
  assert.equal(await quantified('ALL', '<', [], 3), true);
  assert.equal(await quantified('ANY', '<', [[2]], null), null);
  assert.equal(
    await quantified('ANY', '>', [[2n]], '3', 'bigint', 'string'),
    true,
  );
  const invalidInput = input('ANY', 'SELECT 1');
  Reflect.set(invalidInput, 'comparison', 'AND');
  const unsupported = uncorrelated(
    invalidInput,
    () => planned([[2]]),
    'integer',
  );
  const unsupportedComparison = await unsupported.bind();
  assert.throws(() => unsupportedComparison([], () => 3), {
    sqlCode: 'INVALID_ARGUMENT',
    message: 'Unsupported quantified comparison: AND',
  });
});

test('rewrites EXISTS projections while preserving grouping and offset semantics', async () => {
  function query(sql: string): SelectStatement {
    const parsed = parseSql(sql);
    if (parsed.type === 'select' || parsed.type === 'with' ||
      parsed.type === 'values') {
      return parsed;
    }
    throw new Error('Expected a query statement');
  }
  function plannedQueries(queryStatement: SelectStatement): SelectStatement[] {
    const expression = statement('SELECT 1').columns[0]?.expr;
    if (!expression) {throw new Error('Expected a subquery expression');}
    const subquery: Subquery = {
      expression,
      statement: queryStatement,
      kind: 'exists',
      skipped: false,
    };
    const seen: SelectStatement[] = [];
    uncorrelated(subquery, (planned) => {
      seen.push(planned);
      return relation([{ name: 'value', type: 'integer' }]);
    });
    return seen;
  }

  const ordinary = plannedQueries(query('SELECT 1 ORDER BY 1'));
  assert.equal(ordinary.length, 2);
  assert.equal(ordinary[1]?.type, 'select');
  if (ordinary[1]?.type === 'select') {
    assert.equal(ordinary[1].orderBy, undefined);
  }

  const aggregate = plannedQueries(query('SELECT COUNT(*) FROM t'));
  assert.equal(aggregate.length, 2);
  assert.equal(aggregate[1]?.type, 'select');
  if (aggregate[1]?.type === 'select') {
    assert.equal(aggregate[1].columns[0]?.expr.type, 'call');
  }

  assert.equal(plannedQueries(query(
    'SELECT DISTINCT 1 FROM t LIMIT 2 OFFSET 1',
  )).length, 1);
  assert.equal(plannedQueries(query(
    'SELECT id FROM t GROUP BY 1',
  )).length, 1);
  assert.equal(plannedQueries(query(
    'SELECT id AS value FROM t GROUP BY value',
  )).length, 1);
  assert.equal(plannedQueries(query(
    'SELECT id FROM t GROUP BY id',
  )).length, 2);
  assert.equal(plannedQueries(query('VALUES (1)')).length, 1);
  assert.equal(plannedQueries(query(
    'WITH q AS (SELECT 1) SELECT id FROM t GROUP BY 1',
  )).length, 1);

  const nestedWith = plannedQueries(query(
    'WITH q AS (SELECT 1 ORDER BY 1) SELECT * FROM q ORDER BY 1',
  ));
  assert.equal(nestedWith.length, 2);
  assert.equal(nestedWith[1]?.type, 'with');
  if (nestedWith[1]?.type === 'with') {
    assert.equal(nestedWith[1].in.type, 'select');
    if (nestedWith[1].in.type === 'select') {
      assert.equal(nestedWith[1].in.orderBy, undefined);
    }
  }

  const expression = statement('SELECT 1').columns[0]?.expr;
  assert(expression);
  const noColumns = uncorrelated(
    {
      expression,
      statement: query('SELECT 1'),
      kind: 'exists',
      skipped: false,
    },
    () => relation([]),
  );
  assert.equal(noColumns.type, 'boolean');
  assert.equal(await (await noColumns.bind())([]), false);

  const withQuery = query('WITH q AS (SELECT 1) SELECT 1 ORDER BY 1');
  assert.equal(withQuery.type, 'with');
  const wrapped = plannedQueries(withQuery);
  assert.equal(wrapped.length, 2);
  assert.equal(wrapped[1]?.type, 'with');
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

test('keeps the smallest runtime filter from multiple membership subqueries', async () => {
  const parsed = statement(
    'SELECT o.id FROM outer_table o WHERE ' +
      'o.id IN (SELECT i.id FROM inner_table i) AND ' +
      'o.id IN (SELECT j.id FROM inner_table j WHERE j.id = 1)',
  );
  let pushed:
    | readonly {
      column: number;
      values: readonly (number | bigint)[];
    }[]
    | undefined;
  const source = relation(outerColumns, {
    supportsRuntimeFilter: true,
    batches(_signal, filters) {
      pushed = filters;
      return batches([[1], [2]]);
    },
  });
  const prepared = prepareSubqueries(
    parsed,
    source,
    [],
    () => ({
      schema: () => innerColumns,
      plan(query) {
        const values = query.type === 'select' && query.where
          ? [[1]]
          : [[1], [2]];
        return relation(innerColumns, { rows: () => rows(values) });
      },
    }),
    () => false,
  );

  assert.deepEqual(await consumeBatches(prepared.source), [[1], [2]]);
  assert.deepEqual(pushed, [{ column: 0, values: [1] }]);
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
  const input = Array.from({ length: 131_074 }, (_item, index) => [index]);
  const batched = prepare(sql, relation(outerColumns, {
    batches: () => (async function* () {
      yield input.slice(0, 131_073);
      yield input.slice(131_073);
    })(),
  }));
  const signal = executionSignal(
    new AbortController().signal,
    resolveLimits({ maxWorkingMemoryBytes: 100_000_000 }),
  );
  const result = await consumeBatches(batched.source, signal);
  assert.equal(result.length, input.length);
  assert.deepEqual(result[0], [0]);
  assert.deepEqual(result.at(-1), [131_073]);

  const streamed = prepare(sql, relation(outerColumns, {
    rows: () => rows(input),
  }));
  const streamedRows = await consumeRows(streamed.source);
  assert.equal(streamedRows.length, input.length);
  assert.deepEqual(streamedRows[0], [0]);
  assert.deepEqual(streamedRows.at(-1), [131_073]);
});

test('yields cooperatively while buffering correlated outer rows', async () => {
  const sql = 'SELECT COUNT(*) FROM outer_table o WHERE o.id IN (' +
    'SELECT i.id FROM inner_table i WHERE i.id = o.id)';
  const input = Array.from({ length: 1_025 }, (_item, index) => [index]);
  const batched = prepare(sql, relation(outerColumns, {
    batches: () => batches(input),
  }));
  assert.deepEqual(
    await consumeBatches(batched.source, new AbortController().signal),
    input,
  );

  const streamed = prepare(sql, relation(outerColumns, {
    rows: () => rows(input),
  }));
  assert.deepEqual(
    await consumeRows(streamed.source, new AbortController().signal),
    input,
  );
});

test('binds correlated modes across nulls, filters, groups, and restricted scans', async () => {
  const exists = await bindCorrelated(bindingExecution([[1], [2], [null]]));
  assert.equal(await exists([1]), true);
  assert.equal(await exists([3]), false);
  assert.equal(await exists([null]), false);

  const columnValues = [
    1,
    2,
    null,
    ...Array.from({ length: 1_021 }, () => 4),
  ];
  const columnSource = bindingExecution([], {}, {
    columnBatches: () => (async function* () {
      yield {
        rowCount: columnValues.length,
        vectors: [{
          get: (index: number) => columnValues[index] ?? null,
        }],
      };
    })(),
  });
  const columnExists = await bindCorrelated(
    columnSource,
    executionSignal(
      new AbortController().signal,
      resolveLimits({ maxWorkingMemoryBytes: 1_000_000 }),
    ),
  );
  const unsignaledColumnExists = await bindCorrelated(columnSource);
  assert.equal(await columnExists([2]), true);
  assert.equal(await columnExists([3]), false);
  assert.equal(await unsignaledColumnExists([1]), true);

  const differing = await bindCorrelated(bindingExecution([
    [1, 10],
    [1, 20],
    [1, 30],
    [2, null],
    [3, 30],
  ], { differing: 1, predicate: [() => true] }), executionSignal(
    undefined,
    resolveLimits({ maxWorkingMemoryBytes: 1_000_000 }),
  ));
  assert.equal(await differing([1, 99]), true);
  assert.equal(await differing([1, 10]), true);
  assert.equal(await differing([3, 30]), false);
  assert.equal(await differing([2, 10]), false);
  assert.equal(await differing([1, null]), false);
  const unknownSingleKey = await bindCorrelated(bindingExecution([[1, 20]], {
    kind: 'scalar',
    unknownKeys: [true],
  }));
  assert.equal(await unknownSingleKey([1]), 20);

  const membership = await bindCorrelated(bindingExecution([
    [1, 10],
    [1, null],
    [2, 20],
    [null, 30],
  ], { kind: 'IN' }));
  const operand = (row: SqlRow) => row[1] ?? null;
  assert.equal(await membership([1, 10], operand), true);
  assert.equal(await membership([1, 15], operand), null);
  assert.equal(await membership([2, 21], operand), false);
  assert.equal(await membership([3, 21], operand), false);

  const notMembership = await bindCorrelated(bindingExecution([
    [1, 10],
    [1, null],
    [2, 20],
  ], { kind: 'NOT IN' }));
  assert.equal(await notMembership([1, 15], operand), null);
  assert.equal(await notMembership([2, 21], operand), true);

  async function quantified(
    kind: 'ANY' | 'ALL',
    innerRows: readonly SqlRow[],
    probe: SqlValue,
  ): Promise<SqlValue> {
    const evaluate = await bindCorrelated(bindingExecution(innerRows, {
      kind,
      comparisonOperator: '<',
    }));
    return evaluate([1, probe], (row) => row[1] ?? null);
  }

  assert.equal(await quantified('ANY', [[1, 2], [1, 4]], 3), true);
  assert.equal(await quantified('ANY', [[1, 2]], 3), false);
  assert.equal(await quantified('ANY', [[1, null]], 3), null);
  assert.equal(await quantified('ANY', [], 3), false);
  assert.equal(await quantified('ALL', [[1, 4], [1, 5]], 3), true);
  assert.equal(await quantified('ALL', [[1, 4], [1, 2]], 3), false);
  assert.equal(await quantified('ALL', [[1, null]], 3), null);
  assert.equal(await quantified('ALL', [], 3), true);

  const emptyAggregateAny = await bindCorrelated(bindingExecution([], {
    kind: 'ANY',
    comparisonOperator: '<=',
    hasAggregate: true,
    emptyGroup: true,
  }, { emptyAggregate: () => [1, 4] }));
  assert.equal(
    await emptyAggregateAny([1, 4], (row) => row[1] ?? null),
    true,
  );
  const emptyAggregateIn = await bindCorrelated(bindingExecution([], {
    kind: 'IN',
    hasAggregate: true,
    emptyGroup: true,
  }, { emptyAggregate: () => [1, 4] }));
  assert.equal(
    await emptyAggregateIn([1, null], (row) => row[1] ?? null),
    null,
  );

  const manyCandidates = await bindCorrelated(bindingExecution(
    Array.from({ length: 1_024 }, (_value, index) => [1, index]),
    { kind: 'NOT IN' },
  ), new AbortController().signal);
  assert.equal(await manyCandidates([1, -1], () => -1), true);

  const filtered = await bindCorrelated(bindingExecution([
    [1, 10],
    [1, 20],
    [1, 20],
    [1, 30],
    [1, 40],
    [1, 50],
  ], {
    kind: 'NOT IN',
    outerWidth: 2,
    predicate: [(values) => values[2] !== 10],
    project: (values) => values[2] ?? null,
    distinct: true,
    resultWidth: 1,
    limit: 2,
    offset: 1,
  }));
  assert.equal(await filtered([1, 15], () => 99), true);
  const distinctWithoutProjection = await bindCorrelated(bindingExecution([
    [1, 10],
    [1, 10],
  ], {
    kind: 'NOT IN',
    outerWidth: 2,
    distinct: true,
    resultWidth: 1,
  }));
  assert.equal(
    await distinctWithoutProjection([1, 11], (row) => row[1] ?? null),
    true,
  );

  const havingCandidates = await bindCorrelated(bindingExecution([
    [1, 10, true],
    [1, 20, false],
  ], { kind: 'IN', grouped: true, havingSlot: 2 }));
  assert.equal(await havingCandidates([1, 10], operand), true);
  assert.equal(await havingCandidates([1, 20], operand), false);
  const havingAny = await bindCorrelated(bindingExecution([
    [1, 10, true],
    [1, 10, true],
  ], {
    kind: 'ANY',
    comparisonOperator: '<',
    grouped: false,
    havingSlot: 2,
  }), executionSignal(
    undefined,
    resolveLimits({ maxWorkingMemoryBytes: 1_000_000 }),
  ));
  assert.equal(await havingAny([1, 5], operand), true);

  const emptyScalar = await bindCorrelated(bindingExecution([], {
    kind: 'scalar',
    hasAggregate: true,
    grouped: true,
    emptyGroup: true,
  }, { emptyAggregate: () => [7, 42] }));
  assert.equal(await emptyScalar([7]), 42);

  const rejectedEmptyScalar = await bindCorrelated(bindingExecution([], {
    kind: 'scalar',
    hasAggregate: true,
    grouped: true,
    emptyGroup: true,
    havingSlot: 2,
  }, { emptyAggregate: () => [7, 42, false] }));
  assert.equal(await rejectedEmptyScalar([7]), null);

  const emptyMembership = await bindCorrelated(bindingExecution([], {
    kind: 'IN',
    hasAggregate: true,
    grouped: true,
    emptyGroup: true,
  }, { emptyAggregate: () => [7, 42] }));
  assert.equal(await emptyMembership([7], () => 42), true);
  assert.equal(await emptyMembership([7], () => 10), false);

  const emptyExists = await bindCorrelated(bindingExecution([], {
    kind: 'exists',
    hasAggregate: true,
    grouped: true,
    emptyGroup: true,
    predicate: [() => true],
  }, { emptyAggregate: () => [7] }));
  assert.equal(await emptyExists([7]), true);

  const scalar = await bindCorrelated(bindingExecution([
    [1, 7],
    [1, 8],
    [1, 9],
    [2, null],
    [null, 42],
  ], {
    kind: 'scalar',
    hasAggregate: true,
  }, { emptyAggregate: () => [0, 42] }), executionSignal(
    undefined,
    resolveLimits({ maxWorkingMemoryBytes: 1_000_000 }),
  ));
  assert.throws(() => scalar([1]), {
    sqlCode: 'CARDINALITY_VIOLATION',
  });
  assert.equal(await scalar([2]), null);
  assert.equal(await scalar([3]), 42);
  assert.equal(await scalar([null]), 42);
  const missingScalarValue = await bindCorrelated(bindingExecution([], {
    kind: 'scalar',
  }));
  assert.equal(await missingScalarValue([1]), null);
  assert.equal(await missingScalarValue([null]), null);

  const groupedScalar = await bindCorrelated(bindingExecution([
    [1, 7],
    [1, 8],
  ], { kind: 'scalar', grouped: true }));
  await assert.rejects(async () => groupedScalar([1]), {
    sqlCode: 'CARDINALITY_VIOLATION',
  });

  const having = await bindCorrelated(bindingExecution([
    [1, 10, true],
    [1, 12, true],
    [2, 20, false],
  ], { kind: 'scalar', havingSlot: 2 }, {
    emptyAggregate: () => [0, 42, true],
  }));
  assert.equal(await having([1]), 12);
  assert.equal(await having([2]), null);
  assert.equal(await having([3]), 42);

  const havingExists = await bindCorrelated(bindingExecution([
    [1, 10, true],
    [2, 20, false],
  ], { kind: 'exists', havingSlot: 2 }));
  assert.equal(await havingExists([1]), true);
  assert.equal(await havingExists([2]), false);
  assert.equal(await havingExists([null]), false);

  const havingIn = await bindCorrelated(bindingExecution([
    [1, 10, true],
  ], { kind: 'IN', havingSlot: 2 }));
  assert.equal(await havingIn([1, null], operand), null);

  const havingNotIn = await bindCorrelated(bindingExecution([
    [1, 10, true],
  ], { kind: 'NOT IN', havingSlot: 2 }));
  assert.equal(await havingNotIn([2], operand), true);
  assert.equal(await havingNotIn([1, 10], operand), false);

  let planned = 0;
  let plannedStatement: SelectStatement | undefined;
  const restricted = await bindCorrelated(bindingExecution([[1], [2]], {
    restrictedKey: {
      field: { type: 'ref', name: 'id' },
      index: 0,
      distinct: 100_000,
    },
    plan(query, emptyAggregate, drainsInput) {
      planned++;
      plannedStatement = query;
      assert.equal(emptyAggregate, false);
      assert.equal(drainsInput, true);
      return relation(innerColumns, { rows: () => rows([[1]]) });
    },
  }, { estimatedRows: undefined }), undefined, [[1], [2]]);
  assert.equal(planned, 1);
  assert.equal(plannedStatement?.type, 'select');
  assert.equal(await restricted([1]), true);

  let fallbackPlanned = false;
  const unknownDistinct = await bindCorrelated(bindingExecution([[1]], {
    restrictedKey: {
      field: { type: 'ref', name: 'id' },
      index: 0,
      distinct: 0,
    },
    plan() {
      fallbackPlanned = true;
      return relation(innerColumns, { rows: () => rows([[1]]) });
    },
  }, { estimatedRows: undefined }), undefined, [[1]]);
  assert.equal(fallbackPlanned, true);
  assert.equal(await unknownDistinct([1]), true);

  const notRestricted = await bindCorrelated(bindingExecution([[1]], {
    restrictedKey: {
      field: { type: 'ref', name: 'id' },
      index: 0,
      distinct: 100_000,
    },
    plan() {
      throw new Error('An unsafe outer key must not push a scan');
    },
  }), undefined, [[1.5]]);
  assert.equal(await notRestricted([1]), true);

  const incompatibleKeyTypes = await bindCorrelated(bindingExecution([
    [1, 2, 99],
  ], {
    kind: 'IN',
    keyCount: 2,
    unknownKeys: [true, false],
    outerKeys: [(row) => row[0] ?? null, (row) => row[1] ?? null],
  }));
  assert.equal(
    await incompatibleKeyTypes(['1', 2], (row) => row[2] ?? null),
    false,
  );

  const threePartKeys = await bindCorrelated(bindingExecution([
    [1, 2, 3, 42],
    [1, 2, null, 7],
  ], {
    kind: 'IN',
    keyCount: 3,
    unknownKeys: [false, false, false],
    outerKeys: [
      (row) => row[0] ?? null,
      (row) => row[1] ?? null,
      (row) => row[2] ?? null,
    ],
  }));
  assert.equal(await threePartKeys([1, 2, 3], () => 42), true);
  assert.equal(await threePartKeys([1, 2, null], () => 7), false);
});
