import {
  encodeWriteRows, offerIcebergColumns,
} from 'spark-typescript/execution';
import { invalidArgument, SqlError } from '../../shared/errors.ts';
import { convertIcebergField } from '../scan/read-values.ts';
import {
  icebergSource,
  icebergSourceFields,
} from '../scan/table-source.ts';
import type {
  AppendRequest,
  CountRequest,
  IcebergColumn,
  IcebergField,
  IcebergRangeRead,
  IcebergScanTable,
  IcebergSourceOptions,
  WritableIcebergTableProvider,
} from '../../table-source/source.ts';
import type {
  SqlReplacePartitionsOptions,
  SqlWriteOptions,
} from '../catalog/catalog.ts';
import { requireValue } from '../../shared/require-value.ts';
import { applyMutation } from './row-mutations.ts';
import type {
  IcebergMutationTable,
  NativeRow,
} from './row-mutations.ts';
import type { MutationRequest } from '../../session/mutation.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';
import { writeValue } from './write-values.ts';
import type { IcebergRow } from './write-values.ts';
export type { IcebergRow, IcebergValue } from './write-values.ts';
import type { IcebergTableAdmin } from './table-command.ts';
import { createManageHandler } from './writable-table-actions.ts';
import {
  exactLong,
  snapshotRowEstimate,
} from '../table-metadata.ts';
import { validatePartitionOverwrite } from './writable-table-overwrite.ts';

export interface IcebergAppendTable
  extends IcebergScanTable, IcebergTableAdmin<IcebergAppendTable> {
  readonly metadataLocation?: string | undefined;
  append(
    rows: AsyncIterable<IcebergRow, unknown, unknown>,
    options?: SqlWriteOptions,
  ): Promise<IcebergAppendTable>;
  replacePartitions?(
    rows: AsyncIterable<IcebergRow, unknown, unknown>,
    options?: SqlReplacePartitionsOptions,
  ): Promise<IcebergAppendTable>;
}

export function icebergWriteRows(
  rows: AsyncIterable<SqlRow, unknown, unknown>,
  fields: readonly IcebergField[],
  signal?: AbortSignal,
  sourceColumns?: readonly IcebergColumn[],
) {
  let count = 0n;
  function convert(
    input: SqlValue | undefined, index: number, offset: number, row?: SqlRow,
  ) {
    const field = fields[index]!;
    try {
      const value = requireValue(row ? row[index] : input,
        'Missing input value');
      const source = sourceColumns?.[index];
      return writeValue(value, field, source?.type, source?.icebergType);
    } catch (error) {
      throw invalidArgument(
        'INSERT field ' + field.name + ' at row ' +
          (count + BigInt(offset) + 1n) +
          ': ' + (error instanceof Error ? error.message : String(error)),
        { cause: error },
      );
    }
  }
  function encode(row: SqlRow): IcebergRow {
    if (row.length !== fields.length) {
      throw invalidArgument(
        'INSERT values differ from the target column count'
      );
    }
    const output: IcebergRow = {};
    for (let index = 0; index < fields.length; index++) {
      const name = fields[index]!.name;
      const value = convert(undefined, index, 0, row);
      if (name === '__proto__') {
        Object.defineProperty(output, name, {
          value, enumerable: true, writable: true, configurable: true,
        });
      } else {
        output[name] = value;
      }
    }
    count++;
    return output;
  }
  const output = {
    get count() { return count; },
    [Symbol.asyncIterator]() {
      return encodeWriteRows(rows, encode, signal);
    },
  };
  offerIcebergColumns<SqlValue>(
    output, rows, fields.map(({ name }) => name), convert,
    (size) => { count += BigInt(size); }, signal,
  );
  return output;
}

function writeQueue(readSchema: () => string) {
  let settled: Promise<void> = Promise.resolve();
  function enqueue<T>(
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    let cancelQueued: (() => void) | undefined;
    const write = settled.then(() => {
      if (cancelQueued) {
        signal?.removeEventListener('abort', cancelQueued);
      }
      signal?.throwIfAborted();
      return run();
    });
    settled = write.then(
      () => undefined,
      () => undefined,
    );
    if (!signal) {
      return write;
    }
    return new Promise((resolve, reject) => {
      cancelQueued = () => reject(signal.reason);
      if (signal.aborted) {
        cancelQueued();
      } else {
        signal.addEventListener('abort', cancelQueued, { once: true });
      }
      void write.then(resolve, reject);
    });
  }

  function enqueueWrite<T>(
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    const boundSchema = readSchema();
    return enqueue(signal, () => {
      if (boundSchema !== readSchema()) {
        throw new SqlError(
          'INVALID_OPERATION',
          'Iceberg table schema changed while the write was queued. ' +
            'Retry the statement.',
        );
      }
      return run();
    });
  }

  return { enqueue, enqueueWrite };
}

function writeSchemaKey(
  { schema, metadata }: IcebergAppendTable,
  projection: readonly IcebergField[] | undefined,
): string {
  return JSON.stringify(
    [
      metadata?.['current-schema-id'] ?? schema?.['schema-id'],
      schema?.fields,
      projection,
    ],
    (key, value: unknown) => {
      switch (key) {
        case 'doc':
        case 'distinctValues':
        case 'initial-default':
          return undefined;
        case 'write-default':
          return value == null ? undefined : true;
        default:
          return value;
      }
    },
  );
}

function committedSnapshotId(
  table: IcebergAppendTable,
  branch: string | undefined,
): bigint | undefined {
  const metadata = table.metadata;
  const snapshotId = branch === undefined || branch === 'main'
    ? metadata?.['current-snapshot-id']
    : metadata?.refs?.[branch]?.['snapshot-id'];
  return exactLong(snapshotId);
}

async function appendRows(
  current: IcebergAppendTable,
  projection: readonly IcebergField[] | undefined,
  {
    columns,
    sourceColumns,
    rows,
    branch,
    signal,
    overwriteByRowFilter,
    staticPartitionColumns,
    partitionSpecColumns,
  }: AppendRequest,
  overwrite: boolean,
) {
  const metadata = overwrite ? current.metadata : undefined;
  const fieldsByName = new Map(
    icebergSourceFields(current, projection).map((field) => [
      field.name,
      field,
    ]),
  );
  validatePartitionOverwrite(metadata, fieldsByName, {
    overwriteByRowFilter,
    staticPartitionColumns,
    partitionSpecColumns,
  });
  const selected = columns.map(({ name }) => {
    const field = fieldsByName.get(name);
    if (!field) {
      throw new SqlError('COLUMN_NOT_FOUND', 'Unknown Iceberg field: ' + name);
    }
    return field;
  });
  const input = icebergWriteRows(rows, selected, signal, sourceColumns);
  if (overwrite && !current.replacePartitions) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'This Iceberg table does not support partition replacement',
    );
  }
  if (!overwrite && !current.append) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      'This Iceberg table does not support appends',
    );
  }
  const writeOptions: SqlWriteOptions = {
    signal,
    ...(branch !== undefined && { branch }),
  };
  const table = overwrite
    ? await requireValue(
      current.replacePartitions,
      'Missing partition replacement operation',
    ).call(current, input, {
      ...writeOptions,
      ...(overwriteByRowFilter && { overwriteByRowFilter }),
    })
    : await requireValue(
      current.append,
      'Missing append operation',
    ).call(current, input, writeOptions);
  return { table, count: input.count };
}

export type WritableIcebergSourceOptions = Pick<
  IcebergSourceOptions,
  'fields' | 'estimatedRows'
> & {
  /** Count matching DELETE and UPDATE rows before writing. Defaults to true. */
  readonly countMutationRows?: boolean;
};

function appendEstimate(
  estimatedRows: number | undefined,
  overwrite: boolean,
  written: bigint,
): number | undefined {
  if (overwrite) {
    return;
  }
  return estimatedRows === undefined
    ? undefined
    : estimatedRows + Number(written);
}

interface WritableSourceState {
  current: IcebergMutationTable;
  projection: readonly IcebergField[] | undefined;
  estimatedRows: number | undefined;
}

type EnqueueWrite = <T>(
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
) => Promise<T>;

function createMutationWriter(
  countRows: boolean,
  state: WritableSourceState,
  enqueueWrite: EnqueueWrite,
) {
  return (request: MutationRequest) =>
    enqueueWrite(request.signal, async () => {
      const priorSnapshotId = committedSnapshotId(
        state.current,
        request.branch,
      );
      let rowsAffected: bigint | undefined;
      state.current = await mutateTable(
        state.current,
        state.projection,
        request,
        countRows ? (count) => { rowsAffected = count; } : undefined,
      );
      const snapshotId = committedSnapshotId(state.current, request.branch);
      if (
        request.type !== 'update' &&
        (request.branch === undefined || request.branch === 'main')
      ) {
        state.estimatedRows = undefined;
      }
      return {
        ...(rowsAffected !== undefined && { rowsAffected }),
        ...(snapshotId !== undefined && snapshotId !== priorSnapshotId && {
          snapshotId,
        }),
        metadataLocation: state.current.metadataLocation,
      };
    });
}

function createAppendWriter(
  state: WritableSourceState,
  enqueueWrite: EnqueueWrite,
) {
  return (request: AppendRequest, overwrite: boolean) =>
    enqueueWrite(request.signal, async () => {
      const priorSnapshotId = committedSnapshotId(
        state.current,
        request.branch,
      );
      const result = await appendRows(
        state.current,
        state.projection,
        request,
        overwrite,
      );
      state.current = result.table;
      if (request.branch === undefined || request.branch === 'main') {
        state.estimatedRows = appendEstimate(
          state.estimatedRows,
          overwrite,
          result.count,
        );
      }
      const snapshotId = committedSnapshotId(state.current, request.branch);
      return {
        rowsWritten: result.count,
        ...(snapshotId !== undefined && snapshotId !== priorSnapshotId && {
          snapshotId,
        }),
        metadataLocation: state.current.metadataLocation,
      };
    });
}

function mutateTable(
  table: IcebergMutationTable,
  projection: readonly IcebergField[] | undefined,
  request: MutationRequest,
  onRowsAffected?: (count: bigint) => void,
): Promise<IcebergMutationTable> {
  const selected = icebergSourceFields(table, projection);
  const byName = new Map(selected.map((field) => [field.name, field]));
  const field = (name: string) =>
    requireValue(byName.get(name), `Unknown Iceberg field: ${name}`);
  const native = (name: string, value: SqlValue) =>
    writeValue(value, field(name));
  const sql = (row: NativeRow): SqlRow =>
    selected.map(({ name, type }) =>
      convertIcebergField(name, type, row[name]),
    );
  return applyMutation(
    table, request, sql, native, field, selected, onRowsAffected,
  );
}

export function writableIcebergSource(
  table: IcebergMutationTable,
  options?: WritableIcebergSourceOptions,
): WritableIcebergTableProvider;
/**
 * @deprecated Pass the projection in the options object's `fields` property.
 */
export function writableIcebergSource(
  table: IcebergMutationTable,
  fields: readonly IcebergField[],
  options?: WritableIcebergSourceOptions,
): WritableIcebergTableProvider;
export function writableIcebergSource(
  table: IcebergMutationTable,
  optionsOrFields: WritableIcebergSourceOptions | readonly IcebergField[] = {},
  legacyOptions: WritableIcebergSourceOptions = {},
): WritableIcebergTableProvider {
  const isProjection = (
    value: WritableIcebergSourceOptions | readonly IcebergField[],
  ): value is readonly IcebergField[] => Array.isArray(value);
  const settings: WritableIcebergSourceOptions = isProjection(optionsOrFields)
    ? { ...legacyOptions, fields: optionsOrFields }
    : optionsOrFields;
  const state: WritableSourceState = {
    current: table,
    projection: settings.fields,
    estimatedRows: settings.estimatedRows,
  };
  icebergSourceFields(state.current, state.projection);
  const source = () => icebergSource(state.current, {
    fields: state.projection,
    estimatedRows: state.estimatedRows,
  });
  const { enqueue, enqueueWrite } = writeQueue(() =>
    writeSchemaKey(state.current, state.projection),
  );
  const mutate = createMutationWriter(
    settings.countMutationRows ?? true, state, enqueueWrite,
  );
  const write = createAppendWriter(state, enqueueWrite);
  const manage = createManageHandler(
    enqueue,
    () => ({ table: state.current, projection: state.projection }),
    (table, fields) => {
      state.current = table;
      state.projection = fields;
    },
    () => {
      state.estimatedRows = undefined;
    },
  );
  return {
    snapshotForStatement() {
      return source();
    },
    get columns() {
      return source().columns;
    },
    supportsBranchWrites: true,
    supportsPredicatePushdown: true,
    exactColumnPredicates: table.exactColumnPredicates,
    ...(table.countRows && {
      countRows(request: CountRequest) {
        const reader = source();
        return requireValue(reader.countRows, 'Missing count reader').call(
          reader,
          request,
        );
      },
    }),
    atSnapshot(selection) {
      const reader = source();
      return requireValue(
        reader.atSnapshot,
        'Missing snapshot reader',
      ).call(reader, selection);
    },
    ...((table.scanChanges || table.scanAppends) && {
      snapshotRange(
        kind: 'changes' | 'appends',
        options: IcebergRangeRead,
      ) {
        const reader = source();
        return requireValue(
          reader.snapshotRange,
          'Missing snapshot reader',
        ).call(reader, kind, options);
      },
    }),
    metadataTable(name) {
      return source().metadataTable?.(name);
    },
    get estimatedRows() {
      return state.estimatedRows ?? snapshotRowEstimate(state.current.metadata);
    },
    scan(request) {
      return source().scan(request);
    },
    ...(table.deleteWhere || table.deleteWhereWithCount ||
      table.deletePositions ||
      table.updateWhere || table.mergeInto
      ? { mutate }
      : {}),
    append: (request) => write(request, false),
    ...(table.replacePartitions && {
      replacePartitions: (request: AppendRequest) => write(request, true),
    }),
    manage,
  };
}
