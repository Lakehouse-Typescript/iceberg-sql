import { SqlError } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import type { ExprRef, QName } from '../parser/ast.ts';
import { icebergColumn } from '../iceberg/scan/read-values.ts';
import type {
  EngineColumn, IcebergField, IcebergNestedType,
} from '../table-source/source.ts';
import type { SqlRow, SqlValue } from '../values/values.ts';
import { isStruct } from '../values/values.ts';
import { sameIdentifier } from '../parser/identifiers.ts';

export interface ScopeColumn extends EngineColumn {
  readonly qualifier?: string | undefined;
  readonly namespace?: string | undefined;
  readonly qualifiedOnly?: boolean | undefined;
  /** Nullability before an outer join introduced its synthetic NULL rows. */
  readonly joinInputNullable?: boolean | undefined;
}

export type Evaluate<Input = SqlRow> = (row: Input) => SqlValue;

export function matchesQualifier(
  column: ScopeColumn,
  table?: QName,
): boolean {
  if (!table) {
    return !column.qualifiedOnly;
  }
  return (
    sameIdentifier(column.qualifier, table.name) &&
    (table.schema === undefined ||
      sameIdentifier(column.namespace, table.schema))
  );
}

export function findColumnIndex(
  columns: readonly ScopeColumn[],
  reference: ExprRef,
): number {
  let index = -1;
  for (const [i, column] of columns.entries()) {
    if (
      !sameIdentifier(column.name, reference.name) ||
      !matchesQualifier(column, reference.table)
    ) {
      continue;
    }
    if (index !== -1) {
      throw new SqlError(
        'AMBIGUOUS_COLUMN',
        `Ambiguous column: ${reference.name}`,
      );
    }
    index = i;
  }
  return index;
}

export function columnIndex(
  columns: readonly ScopeColumn[],
  reference: ExprRef,
): number {
  const index = findColumnIndex(columns, reference);
  if (index === -1) {
    throw unknownColumn(reference);
  }
  return index;
}

export function unknownColumn(
  reference: ExprRef,
): SqlError<'COLUMN_NOT_FOUND'> {
  return new SqlError(
    'COLUMN_NOT_FOUND',
    'Unknown column: ' + referencePath(reference).join('.'),
  );
}

export function referencePath(reference: ExprRef): string[] {
  const table = reference.table;
  return table
    ? [
        ...(table.path ?? (table.schema === undefined ? [] : [table.schema])),
        table.name,
        reference.name,
      ]
    : [reference.name];
}

export interface ColumnAccess {
  readonly index: number;
  readonly path: readonly string[];
  readonly column: EngineColumn;
}

export function structField(
  type: IcebergNestedType | undefined,
  name: string,
): IcebergField | undefined {
  if (type?.type !== 'struct') {
    return;
  }
  const matches = type.fields.filter((field) =>
    sameIdentifier(field.name, name),
  );
  if (matches.length > 1) {
    throw new SqlError('AMBIGUOUS_COLUMN', `Ambiguous struct field: ${name}`);
  }
  return matches[0];
}

export function findColumnAccess(
  columns: readonly ScopeColumn[],
  reference: ExprRef,
): ColumnAccess | undefined {
  const direct = findColumnIndex(columns, reference);
  if (direct !== -1) {
    const column = requireValue(columns[direct], 'Expected a bound column');
    return { index: direct, path: [], column };
  }
  const parts = referencePath(reference);
  for (let length = parts.length - 1; length > 0; length--) {
    const root = requireValue(parts[length - 1], 'Expected a column name');
    const namespace = parts[length - 2];
    const qualifier =
      namespace === undefined
        ? undefined
        : {
            name: namespace,
            schema: parts.slice(0, length - 2).join('.') || undefined,
          };
    const index = findColumnIndex(columns, {
      type: 'ref',
      name: root,
      table: qualifier,
    });
    if (index === -1) {
      continue;
    }
    const path: string[] = [];
    let field: EngineColumn | undefined = columns[index];
    for (const part of parts.slice(length)) {
      const child = structField(field?.icebergFieldType, part);
      field = child && icebergColumn(child);
      if (child) {
        path.push(child.name);
      }
    }
    if (field) {
      return { index, path, column: field };
    }
  }
}

export function columnAccess(
  columns: readonly ScopeColumn[],
  reference: ExprRef,
): ColumnAccess {
  const access = findColumnAccess(columns, reference);
  if (!access) {
    throw unknownColumn(reference);
  }
  return access;
}

export function readColumn({ index, path }: ColumnAccess): Evaluate {
  if (!path.length) {
    return (row) => row[index] ?? null;
  }
  return (row) => readFields(row[index] ?? null, path);
}

export function readFields(
  value: SqlValue,
  path: readonly string[],
): SqlValue {
  for (const name of path) {
    if (!isStruct(value)) {
      return null;
    }
    if (Object.hasOwn(value.fields, name)) {
      value = value.fields[name] ?? null;
      continue;
    }
    const matches = Object.keys(value.fields).filter((key) =>
      sameIdentifier(key, name),
    );
    if (matches.length > 1) {
      throw new SqlError('AMBIGUOUS_COLUMN', `Ambiguous struct field: ${name}`);
    }
    const key = matches[0];
    value = key === undefined ? null : (value.fields[key] ?? null);
  }
  return value;
}
