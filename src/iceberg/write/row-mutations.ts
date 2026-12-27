import { constantUpdate } from 'spark-typescript/execution';
import {
  invalidArgument, isInvalidValueError, SqlError,
} from '../../shared/errors.ts';
import type {
  IcebergAppendTable,
  IcebergRow,
  IcebergValue,
} from './writable-table-source.ts';
import type { SqlWriteOptions } from '../catalog/catalog.ts';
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
import { countMutationRows } from './row-mutation-count.ts';
import { convertIcebergField, icebergColumn } from '../scan/read-values.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import {
  isImplicitExecutionSignal, workingMemory,
} from '../../runtime/working-memory.ts';
import {
  cooperativeYield, cooperativeYieldDue,
} from '../../runtime/cooperative.ts';
import {
  createSqlMergeSourceIndex, type MergeSourceIndex,
} from './merge-source-index.ts';
import type {
  IcebergField,
  IcebergScanOptions,
} from '../../table-source/source.ts';

export type NativeRow = Readonly<Record<string, unknown>>;
export interface NativePositionDelete {
  readonly path: string;
  readonly position: bigint | number;
}
export type NativeUpdate = (row: NativeRow) => IcebergRow;
export type NativeMergeAction =
  | { action: 'update'; values: IcebergRow }
  | { action: 'delete' };
export interface NativeMergeOptions extends SqlWriteOptions {
  keys: readonly (readonly string[])[];
  nullKeysMatch?: boolean | readonly boolean[];
  equalSignedZeros?: boolean;
  sourceMatchable?: (source: NativeRow) => boolean;
  createSourceIndex?: () => Promise<MergeSourceIndex>;
  onMatch?: (
    target: Readonly<NativeRow>,
    source: Readonly<NativeRow>,
  ) => boolean;
  targetFilter?: IcebergPredicate;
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
  readonly supportsEqualSignedZeroMergeKeys?: boolean | undefined;
  deleteWhere?(
    where: IcebergPredicate,
    options?: SqlWriteOptions,
  ): Promise<IcebergMutationTable>;
  deleteWhereWithCount?(
    where: IcebergPredicate,
    options?: SqlWriteOptions,
  ): Promise<{ table: IcebergMutationTable; rowsAffected: bigint }>;
  deletePositions?(
    positions: Iterable<NativePositionDelete, unknown, unknown>,
    options?: SqlWriteOptions,
  ): Promise<IcebergMutationTable>;
  updateWhere?(
    where: IcebergPredicate,
    update: NativeUpdate,
    options?: SqlWriteOptions & { columnFiles?: boolean },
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

interface MergeSourcePayload {
  values: SqlRow;
  matchable: boolean;
}

function isMergeSourcePayload(value: unknown): value is MergeSourcePayload {
  return value !== null && typeof value === 'object' &&
    'values' in value && Array.isArray(value.values) &&
    'matchable' in value && typeof value.matchable === 'boolean';
}

interface EncodedMergeKey {
  value: IcebergValue | null;
  matchable: boolean;
}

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
  equalSignedZeros: boolean,
) {
  const { name, type } = field;
  const target = icebergColumn(field).type;
  checkMergeKeyType(name, sourceType, target);
  return (value: Exclude<SqlValue, null>): EncodedMergeKey => {
    if (sourceType === 'unknown') {
      checkMergeKeyType(name, valueType(value), target);
    }
    const source = sourceType === 'unknown' ? valueType(value) : sourceType;
    const numeric =
      exactNumericKeys.includes(source) && exactNumericKeys.includes(target);
    let encoded: IcebergValue;
    try {
      encoded = write(name, value);
    } catch (error) {
      if (numeric && isInvalidValueError(error)) {
        return { value: null, matchable: false };
      }
      throw error;
    }
    if (!equalSignedZeros && target === 'double' && encoded === 0) {
      throw invalidArgument(
        `MERGE key ${name} cannot be represented with exact SQL equality`,
      );
    }
    const matchable =
      equal(value, convertIcebergField(name, type, encoded)) === true;
    if (!matchable && !numeric) {
      throw invalidArgument(
        `MERGE key ${name} cannot be represented with exact SQL equality`,
      );
    }
    return { value: encoded, matchable };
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

function positionDelete(
  path: unknown,
  position: unknown,
): NativePositionDelete {
  if (
    typeof path !== 'string' ||
    (typeof position !== 'number' && typeof position !== 'bigint')
  ) {
    throw new SqlError(
      'INVALID_RESPONSE', 'Iceberg scan returned an invalid row position',
    );
  }
  return { path, position };
}

async function deleteMutation(
  table: IcebergMutationTable,
  request: MutationRequest & { type: 'delete' },
  sql: (row: NativeRow) => SqlRow,
  fields: readonly IcebergField[],
  writeOptions: SqlWriteOptions,
  readOptions: Pick<IcebergScanOptions, 'signal' | 'ref'>,
  onRowsAffected?: (count: bigint) => void,
): Promise<IcebergMutationTable> {
  const where = request.whereAfterBind?.() ?? request.where;
  let nativeWhere: IcebergPredicate | undefined;
  if (where.op !== 'runtime') {
    nativeWhere = requireIcebergPredicate(where);
  } else if (!request.prepare) {
    nativeWhere = { op: 'runtime',
      evaluate: (row) => where.evaluate(sql(row)) };
  }
  if (nativeWhere && table.deleteWhereWithCount &&
      (onRowsAffected || !table.deleteWhere)) {
    const result = await table.deleteWhereWithCount(nativeWhere, writeOptions);
    onRowsAffected?.(result.rowsAffected);
    return result.table;
  }
  if (nativeWhere && table.deleteWhere) {
    const count = onRowsAffected && await countMutationRows(
      table, request, sql, fields, readOptions,
    );
    const updated = await table.deleteWhere(nativeWhere, writeOptions);
    if (count !== undefined) {onRowsAffected?.(count);}
    return updated;
  }
  if (request.where.op !== 'runtime') {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'This Iceberg table does not support DELETE',
    );
  }
  const deletePositions = table.deletePositions;
  if (!deletePositions) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'This Iceberg table does not support DELETE filters that require ' +
        'row evaluation',
    );
  }
  const selected = fields.map(({ name }) => name);
  const metadataCollision = [...fields, ...(table.schema?.fields ?? [])]
    .find(({ name }) => name === '_file' || name === '_pos');
  if (metadataCollision) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'DELETE with row evaluation requires Iceberg metadata ' +
        metadataCollision.name,
    );
  }
  const positions: NativePositionDelete[] = [];
  const memory = workingMemory(readOptions.signal)?.reserve('Delete positions');
  try {
    memory?.adjust(memoryEstimateBytes.container);
    for await (const batch of table.scanColumns({
      columns: [...selected, '_file', '_pos'],
      ...readOptions,
    })) {
      readOptions.signal?.throwIfAborted();
      const paths = requireValue(
        batch.columns._file,
        'Iceberg scan omitted file paths',
        'INVALID_RESPONSE',
      );
      const offsets = requireValue(
        batch.columns._pos,
        'Iceberg scan omitted row positions',
        'INVALID_RESPONSE',
      );
      for (let index = 0; index < batch.rowCount; index++) {
        const row: NativeRow = Object.fromEntries(
          selected.map((name) => [
            name,
            requireValue(
              batch.columns[name],
              `Iceberg scan omitted column ${name}`,
              'INVALID_RESPONSE',
            )[index],
          ]),
        );
        const sqlRow = sql(row);
        await request.prepare?.(sqlRow, readOptions.signal);
        if (!request.where.evaluate(sqlRow)) {
          continue;
        }
        const entry = positionDelete(paths[index], offsets[index]);
        memory?.row(
          [entry.path, entry.position],
          memoryEstimateBytes.container + memoryEstimateBytes.rowReference,
        );
        positions.push(entry);
      }
    }
    const result = positions.length
      ? await deletePositions.call(table, positions, writeOptions)
      : table;
    onRowsAffected?.(BigInt(positions.length));
    return result;
  } finally {
    memory?.release();
  }
}

function updateMutation(
  table: IcebergMutationTable,
  request: MutationRequest & { type: 'update' },
  sql: (row: NativeRow) => SqlRow,
  native: (name: string, value: SqlValue) => IcebergValue,
  writeOptions: SqlWriteOptions,
): Promise<IcebergMutationTable> {
  if (!table.updateWhere) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'This Iceberg table does not support UPDATE',
    );
  }
  const where = request.where;
  const update: NativeUpdate = request.constant
    ? constantUpdate(() => nativePatch(request.update([]), native))
    : (row) => nativePatch(request.update(sql(row)), native);
  return table.updateWhere(
    where.op === 'runtime'
      ? { op: 'runtime', evaluate: (row) => where.evaluate(sql(row)) }
      : requireIcebergPredicate(where),
    update,
    {
      ...writeOptions,
      ...(request.columnFiles === undefined
        ? {}
        : { columnFiles: request.columnFiles }),
    },
  );
}

async function mergeMutation(
  table: IcebergMutationTable,
  request: MutationRequest & { type: 'merge' },
  sql: (row: NativeRow) => SqlRow,
  native: (name: string, value: SqlValue) => IcebergValue,
  field: (name: string) => IcebergField,
  writeOptions: SqlWriteOptions,
  readOptions: Pick<IcebergScanOptions, 'signal' | 'ref'>,
): Promise<IcebergMutationTable> {
  if (!table.mergeInto) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'This Iceberg table does not support MERGE INTO',
    );
  }
  const {
    keys, rows, matched, bySource, byTarget,
  } = request;
  const equalSignedZeros = table.supportsEqualSignedZeroMergeKeys === true;
  const keyBindings = keys.map(({ column, evaluate, sourceType }) => ({
    column,
    evaluate,
    encode: bindMergeKey(field(column), sourceType, native, equalSignedZeros),
  }));
  const keyNames = new Set(keys.map(({ column }) => column));
  let payload = '__iceberg_sql_source';
  while (keyNames.has(payload)) {payload += '_';}
  function sourcePayload(value: unknown): MergeSourcePayload {
    if (!isMergeSourcePayload(value)) {
      throw new SqlError(
        'INTERNAL_ERROR', 'MERGE source row payload is missing',
      );
    }
    return value;
  }
  async function* inputs(): AsyncGenerator<NativeRow, void, unknown> {
    let work = 0;
    for await (const row of rows) {
      readOptions.signal?.throwIfAborted();
      if (cooperativeYieldDue(readOptions.signal, ++work)) {
        await cooperativeYield(readOptions.signal);
      }
      const identities = keyBindings.map(
        ({ column, evaluate, encode }) => {
          const value = requireValue(
            evaluate(row), `Missing MERGE key ${column}`,
          );
          const encoded: EncodedMergeKey = value === null
            ? { value: null, matchable: true }
            : encode(value);
          if (
            encoded.value === null &&
            table.supportsUnmatchedNullMergeKeys === false
          ) {
            throw new SqlError(
              'UNSUPPORTED_FEATURE',
              'This Iceberg table cannot merge unmatched NULL or ' +
                'out-of-range keys',
            );
          }
          return { column, ...encoded };
        },
      );
      const matchable = identities.every(({ matchable }) => matchable);
      yield Object.fromEntries([
        ...identities.map(({ column, value }) => [column, value]),
        [payload, { values: row, matchable }],
      ]);
    }
  }
  const nativeAction = (
    action: RowAction | undefined,
  ): NativeMergeAction | undefined => {
    if (!action) {return;}
    return action.type === 'delete'
      ? { action: 'delete' }
      : { action: 'update', values: nativePatch(action.values, native) };
  };
  const input = (row: NativeRow): SqlRow => {
    return sourcePayload(row[payload]).values;
  };
  return table.mergeInto(inputs(), {
    keys: keys.map(({ column }) => [column]),
    nullKeysMatch: keys.map(({ nullsMatch }) => nullsMatch),
    ...(equalSignedZeros && { equalSignedZeros: true }),
    sourceMatchable: (row) => sourcePayload(row[payload]).matchable,
    createSourceIndex: () => createSqlMergeSourceIndex(readOptions.signal),
    ...(request.onMatch && {
      onMatch: (target: Readonly<NativeRow>, source: Readonly<NativeRow>) =>
        request.onMatch?.(sql(target), input(source)) ?? false,
    }),
    ...(request.targetFilter && {
      targetFilter: requireIcebergPredicate(request.targetFilter),
    }),
    ...writeOptions,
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

export async function applyMutation(
  table: IcebergMutationTable,
  request: MutationRequest,
  sql: (row: NativeRow) => SqlRow,
  native: (name: string, value: SqlValue) => IcebergValue,
  field: (name: string) => IcebergField,
  fields: readonly IcebergField[] = table.schema?.fields ?? [],
  onRowsAffected?: (count: bigint) => void,
): Promise<IcebergMutationTable> {
  const { branch, signal } = request;
  // The SQL budget signal has no caller to cancel it. Keep it on SQL
  // operators while allowing native deletes to use their direct scan path.
  const writeOptions: SqlWriteOptions = {
    signal: request.type === 'delete' && signal &&
      isImplicitExecutionSignal(signal)
      ? undefined : signal,
    ...(branch !== undefined && { branch }),
  };
  const readOptions: Pick<IcebergScanOptions, 'signal' | 'ref'> = {
    signal,
    ...(branch !== undefined && { ref: branch }),
  };
  signal?.throwIfAborted();
  if (request.type === 'delete') {
    await request.bind?.(signal);
    return deleteMutation(
      table, request, sql, fields, writeOptions, readOptions, onRowsAffected,
    );
  }
  if (request.type === 'update') {
    await request.bind?.(signal);
    const count = onRowsAffected && await countMutationRows(
      table, request, sql, fields, readOptions,
    );
    if (count !== undefined) {
      onRowsAffected?.(count);
    }
    return updateMutation(table, request, sql, native, writeOptions);
  }
  return mergeMutation(
    table, request, sql, native, field, writeOptions, readOptions,
  );
}
