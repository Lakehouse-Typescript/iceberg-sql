import { invalidArgument, SqlError } from '../shared/errors.ts';
import type {
  EngineColumn,
  RuntimeTableProvider,
} from '../table-source/source.ts';
import { mutationRequest } from './mutation.ts';
import { tableName } from './table-references.ts';
import type { SqlRow, SqlValue } from '../values/values.ts';
import type {
  DataType,
  Expr,
  InsertStatement,
  MutationStatement,
} from '../parser/ast.ts';
import { type SessionPlanner } from './session-plan.ts';
import type { ExecuteResult } from './session.ts';
import { identifierKey, sameIdentifier } from '../parser/identifiers.ts';
import {
  compileExpression,
  expressionChildren,
  expressionType,
  isConstant,
} from '../expression/expression.ts';
import { cast } from '../expression/expression-cast.ts';
import { comparable } from '../table-source/scan-literal.ts';
import type { IcebergPredicate } from '../table-source/scan-predicate.ts';
import { promoteValue } from '../values/values.ts';

interface StaticPartitionValue {
  readonly column: EngineColumn;
  readonly value: SqlValue;
}

function containsQueryExpression(expression: Expr): boolean {
  if (
    expression.type === 'select' || expression.type === 'with' ||
    expression.type === 'values' || expression.type === 'set' ||
    expression.type === 'ordered'
  ) {
    return true;
  }
  return expressionChildren(expression).some(containsQueryExpression);
}

function staticPartitionType(column: EngineColumn): DataType | undefined {
  if (
    column.type === 'integer' || column.type === 'bigint' ||
    column.type === 'double' || column.type === 'boolean' ||
    column.type === 'date' || column.type === 'timestamp' ||
    column.type === 'timestamptz' || column.type === 'string'
  ) {
    return { name: column.type };
  }
  if (column.type === 'decimal') {
    const decimalType = /^decimal\((\d+)\s*,\s*(\d+)\)$/i.exec(
      column.icebergType ?? '',
    );
    return {
      name: 'decimal',
      ...(decimalType && {
        modifiers: [Number(decimalType[1]), Number(decimalType[2])],
      }),
    };
  }
}

function evaluateStaticPartitions(
  statement: InsertStatement,
  target: RuntimeTableProvider,
  planner: SessionPlanner,
  parameters: SqlRow,
): StaticPartitionValue[] {
  const assignments = statement.staticPartitions ?? [];
  const seen = new Set<string>();
  const context = {
    columns: [],
    parameters,
    maxStringLength: planner.maxStringLength,
  };
  return assignments.map(({ column: name, value: expression }) => {
    const key = identifierKey(name.name);
    if (seen.has(key)) {
      throw invalidArgument(
        'Static PARTITION columns must be unique: ' + name.name,
      );
    }
    seen.add(key);
    const matches = target.columns.filter((candidate) =>
      !candidate.hidden && sameIdentifier(candidate.name, name.name),
    );
    if (matches.length > 1) {
      throw new SqlError(
        'AMBIGUOUS_COLUMN',
        'Ambiguous static PARTITION column: ' + name.name,
      );
    }
    const column = matches[0];
    if (!column) {
      throw new SqlError(
        'COLUMN_NOT_FOUND',
        'Unknown static PARTITION column: ' + name.name,
      );
    }
    if (
      containsQueryExpression(expression) || !isConstant(expression, context)
    ) {
      throw invalidArgument(
        'Static PARTITION values must not reference query columns',
      );
    }
    const sourceType = expressionType(expression, context);
    let value = compileExpression(expression, context)([]);
    const type = staticPartitionType(column);
    value = type
      ? cast(type, value, sourceType)
      : promoteValue(value, column.type);
    if (value === null && column.nullable === false) {
      throw invalidArgument(
        'Static PARTITION column cannot be NULL: ' + column.name,
      );
    }
    return { column, value };
  });
}

function staticPartitionFilter(
  assignments: readonly StaticPartitionValue[],
): IcebergPredicate | undefined {
  if (!assignments.length) {
    return;
  }
  const predicates: IcebergPredicate[] = assignments.map(
    ({ column, value }) => {
      const reference = [column.name];
      if (value === null) {
        return { op: 'is-null', column: reference };
      }
      const literal = comparable(column, value, 'eq');
      if (literal === undefined) {
        throw invalidArgument(
          'Static PARTITION value cannot be matched safely: ' + column.name,
        );
      }
      return { op: 'eq', column: reference, value: literal };
    },
  );
  return predicates.length === 1
    ? predicates[0]
    : { op: 'and', predicates };
}

async function* appendStaticPartitionValues(
  rows: AsyncIterable<SqlRow, unknown, unknown>,
  assignments: readonly StaticPartitionValue[],
): AsyncGenerator<SqlRow, void, unknown> {
  for await (const row of rows) {
    yield [...row, ...assignments.map(({ value }) => value)];
  }
}

export async function mutateRows(
  statement: MutationStatement,
  target: RuntimeTableProvider | undefined,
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
  let subqueries:
    | ReturnType<SessionPlanner['prepareMutationSubqueries']>
    | undefined;
  if (
    (statement.type === 'delete' || statement.type === 'update') &&
    statement.where
  ) {
    const { alias, schema, name: targetName } = statement.target;
    const columns = target.columns.filter(({ hidden }) => !hidden).map(
      (column) => ({
        ...column,
        qualifier: alias ?? targetName,
        namespace: alias === undefined ? schema : undefined,
      }),
    );
    subqueries = planner.prepareMutationSubqueries(
      statement.where,
      columns,
      parameters,
    );
  }
  const request = mutationRequest(
    statement,
    target,
    parameters,
    source,
    signal,
    updateOptions,
    planner.maxStringLength,
    subqueries,
  );
  signal?.throwIfAborted();
  return {
    kind: 'write',
    operation: statement.type,
    ...(await target.mutate(request)),
  };
}
function partitionSpecColumns(
  statement: InsertStatement,
  target: RuntimeTableProvider,
  staticPartitions: readonly StaticPartitionValue[],
): EngineColumn[] {
  const names = statement.partitionColumns ??
    staticPartitions.map(({ column }) => ({ name: column.name }));
  const columns: EngineColumn[] = [];
  const seen = new Set<string>();
  for (const { name } of names) {
    const key = identifierKey(name);
    if (seen.has(key)) {
      throw invalidArgument('PARTITION columns must be unique: ' + name);
    }
    seen.add(key);
    const matches = target.columns.filter((candidate) =>
      !candidate.hidden && sameIdentifier(candidate.name, name),
    );
    if (matches.length > 1) {
      throw new SqlError(
        'AMBIGUOUS_COLUMN',
        'Ambiguous PARTITION column: ' + name,
      );
    }
    const column = matches[0];
    if (!column) {
      throw new SqlError(
        'COLUMN_NOT_FOUND',
        'Unknown PARTITION column: ' + name,
      );
    }
    columns.push(column);
  }
  return columns;
}

function insertTargetColumns(
  statement: InsertStatement,
  target: RuntimeTableProvider,
  staticPartitions: readonly StaticPartitionValue[],
  staticKeys: ReadonlySet<string>,
  partitionColumns: readonly EngineColumn[],
): EngineColumn[] {
  const names = statement.columns?.map(({ name }) => name) ??
    target.columns.filter(({ hidden, name }) =>
      !hidden && !staticKeys.has(identifierKey(name)),
    ).map(({ name }) => name);
  if (new Set(names.map(identifierKey)).size !== names.length) {
    throw invalidArgument('INSERT target columns must be unique');
  }
  if (names.some((column) => staticKeys.has(identifierKey(column)))) {
    throw invalidArgument(
      'INSERT target columns cannot also have static PARTITION values',
    );
  }
  if (statement.columns) {
    const outputKeys = new Set(names.map(identifierKey));
    const missingDynamic = partitionColumns.find(
      ({ name }) =>
        !staticKeys.has(identifierKey(name)) &&
        !outputKeys.has(identifierKey(name)),
    );
    if (missingDynamic) {
      throw invalidArgument(
        'INSERT column list omits dynamic PARTITION column: ' +
          missingDynamic.name,
      );
    }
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
      !hidden && nullable === false && !hasWriteDefault &&
      !columns.some((column) => sameIdentifier(column.name, name)) &&
      !staticPartitions.some((assignment) =>
        sameIdentifier(assignment.column.name, name),
      ),
  );
  if (missing) {
    throw invalidArgument('INSERT omits required column: ' + missing.name);
  }
  return columns;
}

export async function insertRows(
  statement: InsertStatement,
  target: RuntimeTableProvider | undefined,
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
  if (statement.staticPartitions?.length && !statement.overwrite) {
    throw invalidArgument('Static PARTITION values require INSERT OVERWRITE');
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
  const staticPartitions = evaluateStaticPartitions(
    statement,
    target,
    planner,
    parameters,
  );
  const staticKeys = new Set(
    staticPartitions.map(({ column }) => identifierKey(column.name)),
  );
  const partitionColumns = partitionSpecColumns(
    statement, target, staticPartitions,
  );
  const columns = insertTargetColumns(
    statement, target, staticPartitions, staticKeys, partitionColumns,
  );
  const source = planner.plan(statement.source, parameters, new Map());
  if (source.columns.length !== columns.length) {
    throw invalidArgument(
      'INSERT source and target have different column counts',
    );
  }
  const allStatic = partitionColumns.length === staticPartitions.length;
  const staticFilter = allStatic && staticPartitionFilter(staticPartitions);
  const overwriteByRowFilter = statement.overwrite === 'table' || staticFilter;
  const outputColumns = [
    ...columns,
    ...staticPartitions.map(({ column }) => column),
  ];
  const sourceColumns = [
    ...source.columns,
    ...staticPartitions.map(({ column }) => column),
  ];
  const rows = staticPartitions.length
    ? appendStaticPartitionValues(source.rows(signal), staticPartitions)
    : source.rows(signal);
  signal?.throwIfAborted();
  const result = await write.call(target, {
    columns: outputColumns,
    sourceColumns,
    rows,
    ...(overwriteByRowFilter && {
      overwriteByRowFilter,
    }),
    ...((overwriteByRowFilter || staticPartitions.length > 0) && {
      staticPartitionColumns: staticPartitions.map(
        ({ column }) => column.name,
      ),
    }),
    ...(partitionColumns.length ? {
      partitionSpecColumns: partitionColumns.map(({ name }) => name),
    } : {}),
    ...(statement.branch !== undefined && { branch: statement.branch }),
    signal: signal,
  });
  if (statement.overwrite) {
    return {
      kind: 'write',
      operation: 'overwrite',
      rowsWritten: result.rowsWritten,
      metadataLocation: result.metadataLocation,
    };
  }
  return {
    kind: 'write',
    operation: 'append',
    rowsAffected: result.rowsWritten,
    metadataLocation: result.metadataLocation,
  };
}
