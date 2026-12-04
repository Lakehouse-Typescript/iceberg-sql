import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SelectStatement } from '../../../src/parser/ast.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import {
  recursiveReferences,
  tableReferenceCount,
  tableReferences,
} from '../../../src/session/table-references.ts';

function query(sql: string): SelectStatement {
  const statement = parseSql(sql);
  switch (statement.type) {
    case 'select':
    case 'with':
    case 'values':
    case 'set':
    case 'ordered':
      return statement;
    default:
      throw new Error('Expected a query');
  }
}

test('collects references through ordered queries and UNNEST sources', () => {
  const ordered = query('SELECT id FROM items ORDER BY id');
  assert.equal(tableReferenceCount(ordered, 'items'), 1);
  assert.equal(tableReferences(ordered).size, 1);

  const unnested = query(
    "SELECT * FROM UNNEST(SPLIT('one,two', ',')) AS values_table(value)",
  );
  assert.equal(tableReferences(unnested).size, 0);
});

test('reports placements that block recursive table references', () => {
  const cases: readonly (readonly [string, string | undefined])[] = [
    ['SELECT id FROM items ORDER BY id', 'ORDER BY'],
    [
      'SELECT id FROM items UNION SELECT id FROM items ORDER BY id',
      'ORDER BY',
    ],
    [
      'SELECT id FROM items UNION SELECT id FROM items LIMIT 2',
      undefined,
    ],
    ['SELECT COUNT(*) FROM items', 'aggregation'],
    ['SELECT ROW_NUMBER() OVER () FROM items', 'window functions'],
    [
      'SELECT l.id FROM lefts l LEFT JOIN items i ON l.id = i.id',
      'LEFT JOIN',
    ],
  ];
  for (const [sql, blocked] of cases) {
    assert.deepEqual(recursiveReferences(query(sql), 'items'), {
      found: true,
      blocked,
    });
  }
  assert.deepEqual(recursiveReferences(
    query('WITH items AS (SELECT 1) SELECT * FROM items'),
    'items',
  ), { found: false, blocked: undefined });
});
