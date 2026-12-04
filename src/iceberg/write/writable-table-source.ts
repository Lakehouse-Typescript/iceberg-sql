import { invalidArgument, SqlError } from '../../shared/errors.ts';
import { convertIcebergField } from '../scan/read-values.ts';
import {
  icebergSource,
  icebergSourceFields,
  icebergSourceOptions,
} from '../scan/table-source.ts';
import type {
  AppendRequest,
  CountRequest,
  Column,
  IcebergField,
  IcebergRangeRead,
  IcebergScanTable,
  IcebergSourceOptions,
  TableCommandResult,
  TableProvider,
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
import type { IcebergRow, IcebergValue } from './write-values.ts';
export type { IcebergRow, IcebergValue } from './write-values.ts';
import { runTableAction } from './table-command.ts';
import type { IcebergTableAdmin, TableAction } from './table-command.ts';
import {
  partitionFields,
  rebindFields,
  snapshotRowEstimate,
} from '../table-metadata.ts';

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
  sourceColumns?: readonly Column[],
) {
  let count = 0n;
  return {
    get count() {
      return count;
    },
    async *[Symbol.asyncIterator](): AsyncGenerator<
      IcebergRow,
      void,
      unknown
    > {
      for await (const row of rows) {
        signal?.throwIfAborted();
        if (row.length !== fields.length) {
          throw invalidArgument(
            'INSERT values differ from the target column count',
          );
        }
        const entries = fields.map(
          (field, index): [string, IcebergValue] => {
            try {
              const value = requireValue(row[index], 'Missing input value');
              return [
                field.name,
                writeValue(
                  value,
                  field,
                  sourceColumns?.[index]?.type,
                  sourceColumns?.[index]?.icebergType,
                ),
              ];
            } catch (error) {
              throw invalidArgument(
                'INSERT field ' +
                  field.name +
                  ' at row ' +
                  (count + 1n) +
                  ': ' +
                  (error instanceof Error ? error.message : String(error)),
                { cause: error },
              );
            }
          },
        );
        count++;
        yield Object.fromEntries(entries);
      }
    },
  };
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

function validatePartitionOverwrite(
  metadata: IcebergAppendTable['metadata'],
  fieldsByName: ReadonlyMap<string, IcebergField>,
  {
    overwriteByRowFilter,
    staticPartitionColumns,
    partitionSpecColumns,
  }: Pick<
    AppendRequest,
    'overwriteByRowFilter' | 'staticPartitionColumns' | 'partitionSpecColumns'
  >,
) {
  const wholeTableOverwrite = overwriteByRowFilter === true;
  const partitionFieldsInMetadata = metadata ? partitionFields(metadata) : [];
  const hasPartitionFields = partitionFieldsInMetadata.some(
    (field) => field.transform !== 'void',
  );
  if (
    !wholeTableOverwrite &&
    metadata &&
    (metadata['partition-specs'] || metadata['partition-spec']) &&
    !hasPartitionFields
  ) {
    throw new SqlError(
      'INVALID_OPERATION',
      'PARTITIONS requires a partitioned Iceberg table',
    );
  }
  if (
    !partitionSpecColumns?.length &&
    (overwriteByRowFilter === undefined || wholeTableOverwrite)
  ) {
    return;
  }
  if (
    !metadata ||
    (overwriteByRowFilter && !staticPartitionColumns?.length) ||
    !hasPartitionFields
  ) {
    throw new SqlError(
      'INVALID_OPERATION',
      'PARTITION overwrite requires a partitioned Iceberg table',
    );
  }
  const partitionSourceIds = new Set(
    partitionFieldsInMetadata
      .filter((field) => field.transform !== 'void')
      .flatMap((field) =>
        field['source-id'] !== undefined
          ? [field['source-id']]
          : field['source-ids'],
      ),
  );
  const columnsToValidate = new Set([
    ...(partitionSpecColumns ?? []),
    ...(staticPartitionColumns ?? []),
  ]);
  const invalidColumn = [...columnsToValidate].find((name) => {
    const field = fieldsByName.get(name);
    return field?.id === undefined || !partitionSourceIds.has(field.id);
  });
  if (invalidColumn) {
    throw new SqlError(
      'INVALID_ARGUMENT',
      'PARTITION column is not a partition source: ' + invalidColumn,
    );
  }
}

type WritableIcebergSourceOptions = Pick<
  IcebergSourceOptions,
  'fields' | 'estimatedRows'
>;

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

function actionResult(
  before: IcebergAppendTable,
  current: IcebergAppendTable,
  action: TableAction,
): TableCommandResult {
  const location = current.metadataLocation;
  const unchanged =
    before === current ||
    (location !== undefined && before.metadataLocation === location);
  const skipped =
    action.type === 'create-ref' && action.ifNotExists && unchanged;
  return {
    status: skipped ? 'skipped' : 'applied',
    metadataLocation: location,
  };
}

function mutateTable(
  table: IcebergMutationTable,
  projection: readonly IcebergField[] | undefined,
  request: MutationRequest,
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
  return applyMutation(table, request, sql, native, field, selected);
}

export function writableIcebergSource(
  table: IcebergMutationTable,
  options?: WritableIcebergSourceOptions,
): TableProvider;
export function writableIcebergSource(
  table: IcebergMutationTable,
  fields: readonly IcebergField[],
  options?: WritableIcebergSourceOptions,
): TableProvider;
export function writableIcebergSource(
  table: IcebergMutationTable,
  options: WritableIcebergSourceOptions | readonly IcebergField[] = {},
  legacy: WritableIcebergSourceOptions = {},
): TableProvider {
  let current: IcebergMutationTable = table;
  const settings = icebergSourceOptions(options, legacy);
  let projection = settings.fields;
  icebergSourceFields(table, projection);
  let estimatedRows = settings.estimatedRows;
  const source = () =>
    icebergSource(current, { fields: projection, estimatedRows });
  const { enqueue, enqueueWrite } = writeQueue(() =>
    writeSchemaKey(current, projection),
  );
  const mutate = (request: MutationRequest) =>
    enqueueWrite(request.signal, async () => {
      current = await mutateTable(current, projection, request);
      if (
        request.type !== 'update' &&
        (request.branch === undefined || request.branch === 'main')
      ) {
        estimatedRows = undefined;
      }
      return { metadataLocation: current.metadataLocation };
    });
  const write = (request: AppendRequest, overwrite: boolean) =>
    enqueueWrite(request.signal, async () => {
      const result = await appendRows(
        current,
        projection,
        request,
        overwrite,
      );
      current = result.table;
      if (request.branch === undefined || request.branch === 'main') {
        estimatedRows = appendEstimate(
          estimatedRows, overwrite, result.count,
        );
      }
      return {
        rowsWritten: result.count,
        metadataLocation: current.metadataLocation,
      };
    });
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
      return estimatedRows ?? snapshotRowEstimate(current.metadata);
    },
    scan(request) {
      return source().scan(request);
    },
    ...(table.deleteWhere || table.updateWhere || table.mergeInto
      ? { mutate }
      : {}),
    append: (request) => write(request, false),
    ...(table.replacePartitions && {
      replacePartitions: (request: AppendRequest) => write(request, true),
    }),
    manage: (
      action: TableAction,
      parameters: SqlRow,
      signal?: AbortSignal,
    ) =>
      enqueue(signal, async (): Promise<TableCommandResult> => {
        const before = current;
        current = await runTableAction(before, action, parameters, signal);
        const after = current.schema?.fields;
        if (projection && after) {
          projection = rebindFields(
            projection,
            before.schema?.fields,
            after,
          );
        }
        estimatedRows = undefined;
        return actionResult(before, current, action);
      }),
  };
}
