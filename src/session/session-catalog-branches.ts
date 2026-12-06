import { SqlError } from '../shared/errors.ts';
import type { QName, Statement } from '../parser/ast.ts';
import { isQuery } from '../query/subquery/subquery.ts';
import type { RuntimeTableProvider } from '../table-source/source.ts';
import {
  forEachTableReference,
  resolvedTable,
  tableKey,
  tableName,
  tableReferences,
} from './table-references.ts';

export function statementTables(statement: Statement): Map<string, QName> {
  if (statement.type === 'explain-analyze') {
    return tableReferences(statement.query);
  }
  if (statement.type === 'insert') {
    return tableReferences(statement.source);
  }
  if (statement.type === 'merge') {
    return tableReferences({
      type: 'select',
      columns: [],
      from: [statement.source],
    });
  }
  if (statement.type === 'delete' && statement.where) {
    return tableReferences({
      type: 'select',
      columns: [],
      where: statement.where,
    });
  }
  if (statement.type === 'update') {
    return tableReferences({
      type: 'select',
      columns: statement.assignments.map(({ value }) => ({ expr: value })),
      ...(statement.where && { where: statement.where }),
    });
  }
  return isQuery(statement) ? tableReferences(statement) : new Map();
}

export function resolveRegisteredBranchFallbacks(
  tables: ReadonlyMap<string, RuntimeTableProvider>,
  statement: Statement,
): ReadonlyMap<string, RuntimeTableProvider> {
  const references = statementTables(statement);
  if ('target' in statement) {
    references.set(tableKey(statement.target), statement.target);
  }
  if (!references.size) {
    return tables;
  }
  const scope = new Map(tables);
  for (const [key, name] of references) {
    const fallback = name.branchFallback;
    if (!fallback) {
      continue;
    }
    const exact = resolvedTable(tables, name);
    if (exact) {
      delete name.branchFallback;
      continue;
    }
    if (fallback.hasSnapshot) {
      throw new SqlError(
        'SYNTAX_ERROR',
        'Use either a branch suffix or an explicit snapshot clause',
      );
    }
    const provider = resolvedTable(tables, fallback.target);
    if (!provider) {
      continue;
    }
    applyResolvedBranchFallback(
      statement,
      key,
      name,
      fallback.target,
      fallback.branch,
      provider,
      scope,
    );
  }
  return scope;
}

export function applyResolvedBranchFallback(
  statement: Statement,
  key: string,
  name: QName,
  target: QName,
  branch: string,
  provider: RuntimeTableProvider,
  scope: Map<string, RuntimeTableProvider>,
): void {
  const branchProvider = provider.atSnapshot?.({ ref: branch });
  if (isWriteTarget(statement, name)) {
    setBranchQualifiers(statement, key, target.name);
    rebaseName(name, target);
    setWriteBranch(statement, branch);
    if (branchProvider) {
      scope.set(key, branchProvider);
    }
    scope.set(tableKey(name), provider);
    return;
  }
  if (!branchProvider) {
    throw new SqlError(
      'INVALID_OPERATION',
      `Branch selection requires an Iceberg table: ${tableName(name)}`,
    );
  }
  setBranchQualifier(name, target.name);
  setBranchQualifiers(statement, key, target.name);
  scope.set(key, branchProvider);
}

export function isWriteTarget(statement: Statement, name: QName): boolean {
  return 'target' in statement && statement.target === name &&
    (statement.type === 'insert' || statement.type === 'delete' ||
      statement.type === 'update' || statement.type === 'merge');
}

export function setWriteBranch(statement: Statement, branch: string): void {
  if (statement.type === 'insert') {
    statement.branch = branch;
  } else if (
    statement.type === 'delete' || statement.type === 'update' ||
    statement.type === 'merge'
  ) {
    statement.target.branch = branch;
  }
}

export function rebaseName(name: QName, target: QName): void {
  name.name = target.name;
  if (target.schema === undefined) {
    delete name.schema;
  } else {
    name.schema = target.schema;
  }
  if (target.path === undefined) {
    delete name.path;
  } else {
    name.path = target.path;
  }
  delete name.branchFallback;
}

export function setBranchQualifier(name: QName, target: string): void {
  const alias: unknown = Reflect.get(name, 'alias');
  if (alias === undefined || alias === null) {
    Object.assign(name, { alias: target });
  }
  delete name.branchFallback;
}

export function setBranchQualifiers(
  statement: Statement,
  key: string,
  target: string,
): void {
  const visit = (query: Parameters<typeof forEachTableReference>[0]) =>
    forEachTableReference(query, (name) => {
      if (tableKey(name) === key && name.branchFallback) {
        setBranchQualifier(name, target);
      }
    });
  if (isQuery(statement)) {
    visit(statement);
  } else if (statement.type === 'explain-analyze') {
    visit(statement.query);
  } else if (statement.type === 'insert') {
    visit(statement.source);
  } else if (statement.type === 'merge') {
    visit({
      type: 'select',
      columns: [],
      from: [statement.source],
    });
  } else if (statement.type === 'delete' && statement.where) {
    visit({ type: 'select', columns: [], where: statement.where });
  }
}
