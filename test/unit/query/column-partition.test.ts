import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isGroupingClause } from '../../../src/parser/ast.ts';
import type { Expr } from '../../../src/parser/ast.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import {
  run as runColumnPartition,
  transfer as transferColumnPartition,
} from '../../../src/query/aggregate/column-partition.ts';
import type {
  ColumnAggregateInput,
  GroupedRowCounts,
} from '../../../src/query/aggregate/column-aggregate.ts';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import type { IcebergColumnBatch } from '../../../src/table-source/source.ts';

const columns: readonly ScopeColumn[] = [
  { name: 'id', type: 'integer', icebergType: 'int' },
];

function input(sql: string): {
  aggregation: ColumnAggregateInput;
  having?: Expr | undefined;
} {
  const statement = parseSql(sql);
  if (statement.type !== 'select') {
    throw new Error('Expected a SELECT statement');
  }
  const keys = statement.groupBy?.items.filter(
    (item): item is Expr => !isGroupingClause(item),
  ) ?? [];
  const calls = statement.columns.flatMap(({ expr }) =>
    expr.type === 'call' ? [expr] : []
  );
  return {
    aggregation: { keys, calls, columns, parameters: [] },
    having: statement.having,
  };
}

function batches(
  values: readonly number[],
): AsyncIterable<IcebergColumnBatch, unknown, unknown> {
  return (async function* (): AsyncGenerator<
    IcebergColumnBatch, void, unknown
  > {
    yield { rowCount: values.length, columns: { id: values } };
  })();
}

test('runs grouped aggregate partitions, ordered HAVING, and packed counts', async () => {
  const basic = input('SELECT id, COUNT(*) FROM t GROUP BY id');
  const groups = await runColumnPartition(
    batches([1, 1, 2, 3, 3]), basic.aggregation,
  );
  assert(Array.isArray(groups));
  assert.deepEqual(groups.map(({ example, rows }) => [example[0], rows]), [
    [1, 2], [2, 1], [3, 2],
  ]);
  assert.deepEqual(transferColumnPartition(groups), []);
  assert.deepEqual(transferColumnPartition(undefined), []);

  const counted = await runColumnPartition(batches([1, 1, 2, 3, 3]), {
    aggregation: basic.aggregation,
    groupCounts: true,
  });
  assert(counted && 'rowCounts' in counted);
  assert.deepEqual(Array.from(counted.rowCounts), [2, 1, 2]);
  assert(transferColumnPartition(counted).length >= 1);

  const dictionaryCounts = {
    columns: [{
      values: Float64Array.of(1, 2),
      indices: Uint32Array.of(0, 0, 1),
    }],
    rowCounts: Float64Array.of(2, 1),
  } satisfies GroupedRowCounts;
  const transferred = transferColumnPartition(dictionaryCounts);
  assert.equal(transferred.length, 3);
  const dictionaryColumn = dictionaryCounts.columns[0];
  assert(dictionaryColumn);
  const dictionaryIndices = dictionaryColumn.indices;
  assert(dictionaryIndices);
  assert(transferred.includes(dictionaryColumn.values.buffer));
  assert(transferred.includes(dictionaryIndices.buffer));

  const ordered = input(
    'SELECT id, COUNT(*) FROM t GROUP BY id HAVING id = 2',
  );
  const having = ordered.having;
  if (!having) {
    throw new Error('Expected a HAVING expression');
  }
  const result = await runColumnPartition(
    batches([1, 1, 2, 3, 3]),
    { aggregation: ordered.aggregation, having },
  );
  assert(result && !Array.isArray(result) && 'first' in result);
  assert.deepEqual(result.passed, [[2, 1n]]);
  assert.equal(result.first?.example[0], 1);
  assert.equal(result.last?.example[0], 3);

  const unsupported = input(
    'SELECT id, COUNT(*) FROM t GROUP BY id + 1',
  ).aggregation;
  await assert.rejects(
    runColumnPartition(batches([1]), unsupported),
    { sqlCode: 'INTERNAL_ERROR', message: /could not bind the aggregate/ },
  );
});
