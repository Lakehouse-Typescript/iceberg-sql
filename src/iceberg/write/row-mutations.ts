import { invalidArgument, SqlError } from '../../shared/errors.ts';
import type {
  IcebergAppendTable,
  IcebergRow,
  IcebergValue,
} from './writable-table-source.ts';
import type { SqlOperationOptions } from '../catalog/catalog.ts';
import type {
  MutationRequest, RowAction, RowPatch,
} from '../../session/mutation.ts';
import {
  requireIcebergPredicate,
} from '../../table-source/scan-predicate.ts';
import type { IcebergPredicate } from '../../table-source/scan-predicate.ts';
import { equal, valueType } from '../../values/values.ts';
import type { SqlRow, SqlType, SqlValue } from '../../values/values.ts';
import { requireValue } from '../../shared/require-value.ts';
import { convertIcebergField, icebergColumn } from '../scan/read-values.ts';
import type { IcebergField } from '../../table-source/source.ts';

export type NativeRow = Readonly<Record<string, unknown>>;
export type NativeUpdate = (row: NativeRow) => IcebergRow;
export type NativeMergeAction =
  | { action: 'update'; values: IcebergRow }
  | { action: 'delete' };
export interface NativeMergeOptions extends SqlOperationOptions {
  keys: readonly (readonly string[])[];
  nullKeysMatch?: boolean;
  whenMatched:
    | ((
        target: NativeRow,
        source: NativeRow,
      ) => NativeMergeAction | undefined)
    | null;
  whenNotMatchedBySource?:
    | ((target: NativeRow) => NativeMergeAction | undefined)
    | undefined;
  whenNotMatched: ((source: NativeRow) => IcebergRow | undefined) | null;
}

export interface IcebergMutationTable extends IcebergAppendTable {
  readonly supportsUnmatchedNullMergeKeys?: boolean | undefined;
  deleteWhere?(
    where: IcebergPredicate,
    options?: SqlOperationOptions,
  ): Promise<IcebergMutationTable>;
  updateWhere?(
    where: IcebergPredicate,
    update: NativeUpdate,
    options?: SqlOperationOptions & { columnFiles?: boolean },
  ): Promise<IcebergMutationTable>;
  mergeInto?(
    rows: AsyncIterable<NativeRow, unknown, unknown>,
    options: NativeMergeOptions,
  ): Promise<IcebergMutationTable>;
}

const exactNumericKeys = ['integer', 'bigint', 'decimal'];
const primitiveKeys = [
  ...exactNumericKeys, 'boolean', 'string', 'date', 'time', 'binary',
  'timestamp', 'timestamptz', 'double',
];

function checkMergeKeyType(name: string, source: SqlType, target: SqlType) {
  if (
    !primitiveKeys.includes(target) ||
    (source !== 'unknown' && source !== target &&
      !(exactNumericKeys.includes(source) && exactNumericKeys.includes(target)))
  ) {
    throw invalidArgument(
      `MERGE key ${name} cannot compare ${source} with ${target} exactly`,
    );
  }
}

function bindMergeKey(
  field: IcebergField,
  sourceType: SqlType,
  write: (name: string, value: SqlValue) => IcebergValue,
) {
  const { name, type } = field;
  const target = icebergColumn(field).type;
  checkMergeKeyType(name, sourceType, target);
  return (value: Exclude<SqlValue, null>): IcebergValue => {
    if (sourceType === 'unknown') {
      checkMergeKeyType(name, valueType(value), target);
    }
    const encoded = write(name, value);
    // Iceberg distinguishes the two floating-point zeros in its key index.
    if (
      (target === 'double' && encoded === 0) ||
      equal(value, convertIcebergField(name, type, encoded)) !== true
    ) {
      throw invalidArgument(
        `MERGE key ${name} cannot be represented with exact SQL equality`,
      );
    }
    return encoded;
  };
}

function nativePatch(
  patch: RowPatch,
  native: (name: string, value: SqlValue) => IcebergValue,
): IcebergRow {
  return Object.fromEntries(
    Object.entries(patch).map(([name, value]) => [name, native(name, value)]),
  );
}

export async function applyMutation(
  table: IcebergMutationTable,
  request: MutationRequest,
  sql: (row: NativeRow) => SqlRow,
  native: (name: string, value: SqlValue) => IcebergValue,
  field: (name: string) => IcebergField,
): Promise<IcebergMutationTable> {
  const { signal } = request;
  signal?.throwIfAborted();
  if (request.type === 'delete') {
    if (!table.deleteWhere) {
      throw new SqlError(
        'UNSUPPORTED_FEATURE',
        'This Iceberg table does not support DELETE',
      );
    }
    return table.deleteWhere(
      requireIcebergPredicate(request.where),
      { signal },
    );
  }
  if (request.type === 'update') {
    if (!table.updateWhere) {
      throw new SqlError(
        'UNSUPPORTED_FEATURE',
        'This Iceberg table does not support UPDATE',
      );
    }
    return table.updateWhere(
      requireIcebergPredicate(request.where),
      (row) => nativePatch(request.update(sql(row)), native),
      {
        signal,
        ...(request.columnFiles === undefined
          ? {}
          : { columnFiles: request.columnFiles }),
      },
    );
  }
  if (!table.mergeInto) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'This Iceberg table does not support MERGE INTO',
    );
  }
  const { keys, rows, matched, bySource, byTarget } = request;
  const keyBindings = keys.map(({ column, index, sourceType }) => ({
    column, index,
    encode: bindMergeKey(field(column), sourceType ?? 'unknown', native),
  }));
  const keyNames = new Set(keys.map(({ column }) => column));
  let payload = '__iceberg_sql_source';
  while (keyNames.has(payload)) {
    payload += '_';
  }
  async function* inputs(): AsyncGenerator<NativeRow, void, unknown> {
    for await (const row of rows) {
      signal?.throwIfAborted();
      const identities = keyBindings.map(
        ({ column, index, encode }): [string, IcebergValue] => {
          const value = requireValue(
            row[index],
            `Missing MERGE key ${column}`,
          );
          if (value === null && !table.supportsUnmatchedNullMergeKeys) {
            throw new SqlError(
              'UNSUPPORTED_FEATURE',
              'This Iceberg table cannot merge unmatched NULL keys',
            );
          }
          return [column, value === null ? null : encode(value)];
        },
      );
      yield Object.fromEntries([...identities, [payload, row]]);
    }
  }
  const nativeAction = (
    action: RowAction | undefined,
  ): NativeMergeAction | undefined => {
    if (!action) {
      return;
    }
    return action.type === 'delete'
      ? { action: 'delete' }
      : { action: 'update', values: nativePatch(action.values, native) };
  };
  const input = (row: NativeRow): SqlRow => {
    const value = row[payload];
    // This payload is the SQL row attached by inputs().
    if (!isSourceRow(value)) {
      throw new SqlError(
        'INTERNAL_ERROR',
        'MERGE source row payload is missing',
      );
    }
    return value;
  };
  return table.mergeInto(inputs(), {
    keys: keys.map(({ column }) => [column]),
    nullKeysMatch: false,
    signal,
    whenMatched: matched
      ? (target, source) => nativeAction(matched(sql(target), input(source)))
      : null,
    whenNotMatchedBySource: bySource
      ? (row) => nativeAction(bySource(sql(row)))
      : undefined,
    whenNotMatched: byTarget
      ? (row) => {
          const patch = byTarget(input(row));
          return patch && nativePatch(patch, native);
        }
      : null,
  });
}

function isSourceRow(value: unknown): value is SqlRow {
  return Array.isArray(value);
}
