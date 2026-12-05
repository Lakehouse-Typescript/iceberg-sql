import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memorySource } from '../../../src/index.ts';
import type { QName, Statement } from '../../../src/parser/ast.ts';
import { parseSql } from '../../../src/parser/parse.ts';
import {
  isWriteTarget,
  rebaseName,
  resolveRegisteredBranchFallbacks,
  setBranchQualifier,
  statementTables,
} from '../../../src/session/session-catalog-branches.ts';
import {
  forEachTableReference,
  registeredTableKey,
  tableKey,
} from '../../../src/session/table-references.ts';
import type {
  TableProviderWithCapabilities,
} from '../../../src/table-source/source.ts';

function branchReference(sql: string): { statement: Statement; name: QName } {
  const statement = parseSql(sql);
  const name = [...statementTables(statement).values()].find((value) =>
    value.branchFallback
  );
  assert(name);
  return { statement, name };
}

function branchTables() {
  const table = memorySource([{ name: 'id', type: 'integer' }], [[1]]);
  const branch = memorySource([{ name: 'id', type: 'integer' }], [[2]]);
  const refs: string[] = [];
  const provider: TableProviderWithCapabilities = {
    ...table,
    atSnapshot({ ref }) {
      refs.push(ref ?? '');
      return branch;
    },
  };
  return {
    branch,
    provider,
    refs,
    tables: new Map([[registeredTableKey('s'), provider]]),
  };
}

function statementTarget(statement: Statement): QName {
  if (!('target' in statement)) {
    throw new Error('Expected a mutation statement');
  }
  return statement.target;
}

function aliasOf(name: QName): unknown {
  const alias: unknown = Reflect.get(name, 'alias');
  return alias;
}

test('resolves registered branch reads and preserves explicit table aliases', () => {
  const { branch, tables, refs } = branchTables();
  const noReferences = parseSql('SELECT 1');
  assert.equal(
    resolveRegisteredBranchFallbacks(tables, noReferences),
    tables,
  );

  const query = parseSql(
    'SELECT * FROM s.branch_draft first ' +
      'JOIN s.branch_draft second ON first.id = second.id',
  );
  assert.equal(query.type, 'select');
  if (query.type !== 'select') {
    throw new Error('Expected a SELECT query');
  }

  const names: QName[] = [];
  forEachTableReference(query, (name) => names.push(name));
  const branchKey = tableKey(names[0] ?? { name: 'branch_draft', schema: 's' });
  const resolved = resolveRegisteredBranchFallbacks(tables, query);

  assert.deepEqual(
    names.map(aliasOf).toSorted(),
    ['first', 'second'],
  );
  assert(names.every((name) => name.branchFallback === undefined));
  assert.equal(resolved.get(branchKey), branch);
  assert.deepEqual(refs, ['draft']);

  const explained = branchReference(
    'EXPLAIN ANALYZE SELECT * FROM s.branch_draft',
  );
  resolveRegisteredBranchFallbacks(tables, explained.statement);
  assert.equal(Reflect.get(explained.name, 'alias'), 's');

  const registered = tables.get(registeredTableKey('s'));
  assert(registered);
  const exactTables = new Map([
    [registeredTableKey('s.branch_draft'), registered],
  ]);
  const exact = branchReference('SELECT * FROM s.branch_draft');
  const exactScope = resolveRegisteredBranchFallbacks(
    exactTables,
    exact.statement,
  );
  assert.equal(exact.name.branchFallback, undefined);
  assert.equal(
    exactScope.get(registeredTableKey('s.branch_draft')),
    exactTables.get(registeredTableKey('s.branch_draft')),
  );
});

test('rejects branch reads with snapshot clauses or without snapshot support', () => {
  const { tables } = branchTables();
  const snapshot = branchReference(
    'SELECT * FROM s.branch_draft FOR VERSION AS OF 1',
  );
  assert.throws(
    () => resolveRegisteredBranchFallbacks(tables, snapshot.statement),
    {
      sqlCode: 'SYNTAX_ERROR',
      message: 'Use either a branch suffix or an explicit snapshot clause',
    },
  );

  const regular = memorySource([{ name: 'id', type: 'integer' }], [[1]]);
  const noHistory = branchReference('SELECT * FROM s.branch_draft');
  assert.throws(
    () => resolveRegisteredBranchFallbacks(
      new Map([[registeredTableKey('s'), regular]]),
      noHistory.statement,
    ),
    {
      sqlCode: 'INVALID_OPERATION',
      message: 'Branch selection requires an Iceberg table: s.branch_draft',
    },
  );

  const missing = branchReference('SELECT * FROM missing.branch_draft');
  assert.equal(
    resolveRegisteredBranchFallbacks(new Map(), missing.statement).size,
    0,
  );
});

test('rebases registered branch mutations and carries branch write options', () => {
  const { branch, provider, tables, refs } = branchTables();
  const statements = [
    'INSERT INTO s.branch_draft VALUES (1)',
    'DELETE FROM s.branch_draft WHERE id = 1',
    'UPDATE s.branch_draft SET id = 2',
    'MERGE INTO s.branch_draft USING t ON s.id = t.id ' +
      'WHEN MATCHED THEN DELETE',
  ];

  for (const sql of statements) {
    const statement = parseSql(sql);
    const target = statementTarget(statement);
    const branchKey = tableKey(target);
    assert.equal(isWriteTarget(statement, target), true);

    const resolved = resolveRegisteredBranchFallbacks(tables, statement);

    assert.equal(target.name, 's');
    assert.equal(target.schema, undefined);
    assert.equal(target.branchFallback, undefined);
    assert.equal(
      statement.type === 'insert'
        ? statement.branch
        : Reflect.get(target, 'branch'),
      'draft',
    );
    assert.equal(resolved.get(branchKey), branch);
    assert.equal(resolved.get(tableKey({ name: 's' })), provider);
  }
  assert.deepEqual(refs, ['draft', 'draft', 'draft', 'draft']);

  const noSnapshot = memorySource([{ name: 'id', type: 'integer' }], [[1]]);
  const insert = parseSql('INSERT INTO s.branch_draft VALUES (2)');
  const insertTarget = statementTarget(insert);
  const branchKey = tableKey(insertTarget);
  const resolved = resolveRegisteredBranchFallbacks(
    new Map([[registeredTableKey('s'), noSnapshot]]),
    insert,
  );
  assert.equal(insert.type, 'insert');
  if (insert.type === 'insert') {
    assert.equal(insert.branch, 'draft');
  }
  assert.equal(resolved.get(branchKey), undefined);
  assert.equal(resolved.get(tableKey({ name: 's' })), noSnapshot);
});

test('rebases qualified names and assigns branch aliases only when absent', () => {
  const qualified: QName = {
    name: 'branch_draft',
    schema: 'lake.reporting',
    path: ['lake', 'reporting'],
    branchFallback: {
      target: { name: 'events', schema: 'reporting', path: ['lake'] },
      branch: 'draft',
    },
  };
  rebaseName(qualified, {
    name: 'events',
    schema: 'reporting',
    path: ['lake'],
  });
  assert.deepEqual(qualified, {
    name: 'events',
    schema: 'reporting',
    path: ['lake'],
  });

  const unqualified: QName = {
    name: 'branch_draft',
    schema: 's',
    path: ['s'],
    branchFallback: { target: { name: 's' }, branch: 'draft' },
  };
  rebaseName(unqualified, { name: 's' });
  assert.deepEqual(unqualified, { name: 's' });

  const implicit: QName = { name: 'branch_draft' };
  setBranchQualifier(implicit, 's');
  assert.equal(Reflect.get(implicit, 'alias'), 's');

  const nullAlias: QName = { name: 'branch_draft' };
  assert.equal(
    Reflect.defineProperty(nullAlias, 'alias', {
      value: null,
      configurable: true,
      writable: true,
    }),
    true,
  );
  setBranchQualifier(nullAlias, 's');
  assert.equal(Reflect.get(nullAlias, 'alias'), 's');

  const explicit = Object.assign(
    { name: 'branch_draft' },
    { alias: 'chosen' },
  );
  setBranchQualifier(explicit, 's');
  assert.equal(Reflect.get(explicit, 'alias'), 'chosen');
});
