import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSql } from '../../../src/parser/parse.ts';
import type { MutationStatement } from '../../../src/parser/ast.ts';
import type { Relation } from '../../../src/query-plan/plan.ts';
import { mutationRequest } from '../../../src/session/mutation.ts';
import type { ScopeColumn } from '../../../src/expression/expression.ts';
import type { TableProvider } from '../../../src/table-source/source.ts';

const targetColumns: readonly ScopeColumn[] = [
  { name: 'id', type: 'integer', nullable: false },
  { name: 'label', type: 'string' },
];

const provider: TableProvider = {
  columns: targetColumns,
  async *scan() {},
};

function mutation(sql: string): MutationStatement {
  const statement = parseSql(sql);
  if (
    statement.type !== 'delete' &&
    statement.type !== 'update' &&
    statement.type !== 'merge'
  ) {
    throw new Error('Expected a mutation statement');
  }
  return statement;
}

function sourceRelation(
  columns: readonly ScopeColumn[] = [
    { name: 'id', type: 'integer', qualifier: 's' },
    { name: 'label', type: 'string', qualifier: 's' },
  ],
): Relation {
  return {
    columns,
    plan: { operator: 'Values' },
    async *rows() {
      yield [2, 'new'];
    },
  };
}

test('plans DELETE and UPDATE requests with exact predicates and assignments', () => {
  const deleteRequest = mutationRequest(
    mutation('DELETE FROM target'),
    provider,
    [],
  );
  assert.equal(deleteRequest.type, 'delete');
  if (deleteRequest.type === 'delete') {
    assert.deepEqual(deleteRequest.where, {
      op: 'or',
      predicates: [
        { op: 'is-null', column: ['id'] },
        { op: 'not-null', column: ['id'] },
      ],
    });
  }

  const updateRequest = mutationRequest(
    mutation("UPDATE target SET label = 'changed' WHERE id >= 3"),
    provider,
    [],
    undefined,
    undefined,
    { columnFiles: true },
  );
  assert.equal(updateRequest.type, 'update');
  if (updateRequest.type === 'update') {
    assert.deepEqual(updateRequest.where, {
      op: 'gte', column: ['id'], value: 3,
    });
    assert.deepEqual(updateRequest.update([1, 'old']), { label: 'changed' });
    assert.equal(updateRequest.columnFiles, true);
  }
  assert.throws(() => mutationRequest(
    mutation('DELETE FROM target WHERE id % 2 = 0'),
    provider,
    [],
  ), { sqlCode: 'UNSUPPORTED_FEATURE' });
});

test('plans MERGE clauses for matched and unmatched target and source rows', async () => {
  const statement = mutation(
    'MERGE INTO target t USING (SELECT 2 AS id, \'new\' AS label) s ' +
      'ON t.id = s.id WHEN MATCHED THEN UPDATE SET label = s.label ' +
      'WHEN NOT MATCHED BY TARGET THEN INSERT * ' +
      'WHEN NOT MATCHED BY SOURCE THEN DELETE',
  );
  assert.equal(statement.type, 'merge');
  if (statement.type !== 'merge') {
    return;
  }
  const request = mutationRequest(
    statement,
    provider,
    [],
    sourceRelation(),
  );
  assert.equal(request.type, 'merge');
  if (request.type !== 'merge') {
    return;
  }
  assert.deepEqual(request.keys, [{
    column: 'id', index: 0, sourceType: 'integer',
  }]);
  assert.deepEqual(request.matched?.([2, 'old'], [2, 'new']), {
    type: 'update', values: { label: 'new' },
  });
  assert.deepEqual(request.byTarget?.([2, 'new']), { id: 2, label: 'new' });
  assert.deepEqual(request.bySource?.([2, 'old']), { type: 'delete' });
  assert.deepEqual(await Array.fromAsync(request.rows), [[2, 'new']]);

  const starAndValues = mutationRequest(
    mutation(
      'MERGE INTO target t USING (SELECT 2 AS id, \'new\' AS label) s ' +
        'ON t.id = s.id WHEN MATCHED THEN UPDATE SET * ' +
        'WHEN NOT MATCHED BY TARGET THEN ' +
        'INSERT (id, label) VALUES (s.id, s.label)',
    ),
    provider,
    [],
    sourceRelation(),
  );
  assert.equal(starAndValues.type, 'merge');
  if (starAndValues.type === 'merge') {
    assert.deepEqual(starAndValues.matched?.([1, 'old'], [2, 'new']), {
      type: 'update', values: { id: 2, label: 'new' },
    });
    assert.deepEqual(starAndValues.byTarget?.([2, 'new']), {
      id: 2, label: 'new',
    });
  }
});

test('rejects invalid MERGE keys, duplicate assignments, and omitted required fields', () => {
  const invalidKeys = mutation(
    'MERGE INTO target t USING (SELECT 2 AS id) s ON t.id > s.id ' +
      'WHEN NOT MATCHED BY TARGET THEN INSERT *',
  );
  assert.throws(() => mutationRequest(
    invalidKeys,
    provider,
    [],
    sourceRelation([{ name: 'id', type: 'integer', qualifier: 's' }]),
  ), { sqlCode: 'INVALID_ARGUMENT' });

  const sameSide = mutation(
    'MERGE INTO target t USING (SELECT 2 AS id) s ON t.id = t.label ' +
      'WHEN NOT MATCHED BY TARGET THEN INSERT *',
  );
  assert.throws(() => mutationRequest(
    sameSide,
    provider,
    [],
    sourceRelation([{ name: 'id', type: 'integer', qualifier: 's' }]),
  ), /must match a target column to a source column/);

  const missingColumn = mutation(
    'MERGE INTO target t USING (SELECT 2 AS id) s ON t.id = s.id ' +
      'WHEN NOT MATCHED BY TARGET THEN INSERT (label) VALUES (s.label)',
  );
  assert.throws(() => mutationRequest(
    missingColumn,
    provider,
    [],
    sourceRelation(),
  ), /omits required column: id/);

  const duplicate = mutation(
    'MERGE INTO target t USING (SELECT 2 AS id) s ON t.id = s.id ' +
      'WHEN MATCHED THEN UPDATE SET label = \'a\', label = \'b\'',
  );
  assert.throws(() => mutationRequest(
    duplicate,
    provider,
    [],
    sourceRelation([{ name: 'id', type: 'integer', qualifier: 's' }]),
  ), /target columns must be unique/);

  const duplicateTerminal = mutation(
    'MERGE INTO target t USING (SELECT 2 AS id) s ON t.id = s.id ' +
      'WHEN MATCHED THEN DELETE ' +
      'WHEN MATCHED AND t.id > 0 THEN DELETE',
  );
  assert.throws(() => mutationRequest(
    duplicateTerminal,
    provider,
    [],
    sourceRelation([{ name: 'id', type: 'integer', qualifier: 's' }]),
  ), /unconditional MERGE clause must be last/);

  const insertCountMismatch = mutation(
    'MERGE INTO target t USING (SELECT 2 AS id) s ON t.id = s.id ' +
      'WHEN NOT MATCHED BY TARGET THEN INSERT (id, label) VALUES (s.id)',
  );
  assert.throws(() => mutationRequest(
    insertCountMismatch,
    provider,
    [],
    sourceRelation([{ name: 'id', type: 'integer', qualifier: 's' }]),
  ), /column and value counts differ/);
});
