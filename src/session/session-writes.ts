import { invalidArgument, SqlError } from '../shared/errors.ts';
import type { TableProvider } from '../table-source/source.ts';
import { mutationRequest } from './mutation.ts';
import { tableName } from './table-references.ts';
import type { SqlRow } from '../values/values.ts';
import type { InsertStatement, MutationStatement } from '../parser/ast.ts';
import { type SessionPlanner } from './session-plan.ts';
import type { ExecuteResult } from './session.ts';
import { identifierKey, sameIdentifier } from '../parser/identifiers.ts';

export async function mutateRows(
  statement: MutationStatement,
  target: TableProvider | undefined,
  planner: SessionPlanner,
  parameters: SqlRow,
  signal?: AbortSignal,
  updateOptions?: { readonly columnFiles?: boolean },
): Promise<ExecuteResult> {
  const name = tableName(statement.target);
  if (!target?.mutate) {
    throw new SqlError(
      target ? 'UNSUPPORTED_FEATURE' : 'TABLE_NOT_FOUND',
      target
        ? `Row mutations are unavailable for table: ${name}`
        : `Unknown table: ${name}`,
    );
  }
  if (statement.target.branch !== undefined && !target.supportsBranchWrites) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      `Branch writes are unavailable for table: ${name}`,
    );
  }
  const source =
    statement.type === 'merge'
      ? planner.from(
          {
            type: 'select',
            columns: [{ expr: { type: 'ref', name: '*' } }],
            from: [statement.source],
          },
          parameters,
          new Map(),
        ).source
      : undefined;
  const request = mutationRequest(
    statement,
    target,
    parameters,
    source,
    signal,
    updateOptions,
    planner.maxStringLength,
  );
  signal?.throwIfAborted();
  return { kind: 'write', ...(await target.mutate(request)) };
}
export async function insertRows(
  statement: InsertStatement,
  target: TableProvider | undefined,
  planner: SessionPlanner,
  parameters: SqlRow,
  signal?: AbortSignal,
): Promise<ExecuteResult> {
  const name = tableName(statement.target);
  if (!target) {
    throw new SqlError('TABLE_NOT_FOUND', 'Unknown table: ' + name);
  }
  if (statement.branch !== undefined && !target.supportsBranchWrites) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      `Branch writes are unavailable for table: ${name}`,
    );
  }
  const write = statement.overwrite
    ? target.replacePartitions
    : target.append;
  if (!write) {
    throw new SqlError(
      statement.overwrite ? 'UNSUPPORTED_FEATURE' : 'INVALID_OPERATION',
      statement.overwrite
        ? 'Partition overwrite is unavailable for table: ' + name
        : 'Table is read-only: ' + name,
    );
  }
  const names =
    statement.columns?.map(({ name }) => name) ??
    target.columns.filter(({ hidden }) => !hidden).map(({ name }) => name);
  if (new Set(names.map(identifierKey)).size !== names.length) {
    throw invalidArgument('INSERT target columns must be unique');
  }
  const columns = names.map((name) => {
    const matches = target.columns.filter((candidate) =>
      !candidate.hidden && sameIdentifier(candidate.name, name),
    );
    if (matches.length > 1) {
      throw new SqlError(
        'AMBIGUOUS_COLUMN',
        'Ambiguous INSERT target column: ' + name,
      );
    }
    const column = matches[0];
    if (!column) {
      throw new SqlError(
        'COLUMN_NOT_FOUND',
        'Unknown INSERT target column: ' + name,
      );
    }
    return column;
  });
  const missing = target.columns.find(
    ({ name, nullable, hasWriteDefault, hidden }) =>
      !hidden &&
      nullable === false && !hasWriteDefault &&
      !columns.some((column) => column.name === name),
  );
  if (missing) {
    throw invalidArgument('INSERT omits required column: ' + missing.name);
  }
  const source = planner.plan(statement.source, parameters, new Map());
  if (source.columns.length !== columns.length) {
    throw invalidArgument(
      'INSERT source and target have different column counts',
    );
  }
  signal?.throwIfAborted();
  const result = await write.call(target, {
    columns,
    sourceColumns: source.columns,
    rows: source.rows(signal),
    ...(statement.branch !== undefined && { branch: statement.branch }),
    signal: signal,
  });
  return {
    kind: 'write',
    ...(statement.overwrite
      ? { rowsWritten: result.rowsWritten }
      : { rowsAffected: result.rowsWritten }),
    metadataLocation: result.metadataLocation,
  };
}
