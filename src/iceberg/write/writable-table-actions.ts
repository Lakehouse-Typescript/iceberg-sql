import { SqlError } from '../../shared/errors.ts';
import { runTableAction } from './table-command.ts';
import type {
  RemoveOrphanFilesResult,
  TableAction,
} from './table-command.ts';
import type { IcebergMutationTable } from './row-mutations.ts';
import type {
  IcebergField,
  TableCommandResult,
} from '../../table-source/source.ts';
import type { SqlRow } from '../../values/values.ts';
import { rebindFields } from '../table-metadata.ts';

export interface ManagedIcebergTable {
  readonly table: IcebergMutationTable;
  readonly projection: readonly IcebergField[] | undefined;
  readonly result: TableCommandResult;
}

function isWritableTable(value: unknown): value is IcebergMutationTable {
  return value !== null && typeof value === 'object' &&
    'scanColumns' in value && typeof value.scanColumns === 'function' &&
    'append' in value && typeof value.append === 'function';
}

function actionResult(
  before: IcebergMutationTable,
  current: IcebergMutationTable,
  action: TableAction,
): TableCommandResult {
  const location = current.metadataLocation;
  const unchanged = before === current ||
    (location !== undefined && before.metadataLocation === location);
  const skipped = action.type === 'create-ref' &&
    action.ifNotExists && unchanged;
  return {
    status: skipped ? 'skipped' : 'applied',
    metadataLocation: location,
  };
}

type Enqueue = <Result>(
  signal: AbortSignal | undefined,
  run: () => Promise<Result>,
) => Promise<Result>;

export function createManageHandler(
  enqueue: Enqueue,
  readState: () => {
    table: IcebergMutationTable;
    projection: readonly IcebergField[] | undefined;
  },
  saveState: (
    table: IcebergMutationTable,
    projection: readonly IcebergField[] | undefined,
  ) => void,
  clearEstimate: () => void,
) {
  return (
    action: TableAction,
    parameters: SqlRow,
    signal?: AbortSignal,
  ) =>
    enqueue(signal, async (): Promise<TableCommandResult> => {
      const state = readState();
      const managed = await manageIcebergTable(
        state.table,
        state.projection,
        action,
        parameters,
        signal,
      );
      saveState(managed.table, managed.projection);
      clearEstimate();
      return managed.result;
    });
}

export async function manageIcebergTable(
  before: IcebergMutationTable,
  projection: readonly IcebergField[] | undefined,
  action: TableAction,
  parameters: SqlRow,
  signal?: AbortSignal,
): Promise<ManagedIcebergTable> {
  let current = before;
  let orphanFileCleanup: RemoveOrphanFilesResult | undefined;
  if (action.type === 'remove-orphan-files') {
    orphanFileCleanup = await runTableAction(
      before,
      action,
      parameters,
      signal,
    );
  } else {
    const updated = await runTableAction(
      before,
      action,
      parameters,
      signal,
    );
    if (!isWritableTable(updated)) {
      throw new SqlError(
        'INVALID_RESPONSE',
        'Iceberg table action did not return a writable table',
      );
    }
    current = updated;
  }
  const nextFields = current.schema?.fields;
  if (projection && nextFields) {
    projection = rebindFields(projection, before.schema?.fields, nextFields);
  }
  return {
    table: current,
    projection,
    result: {
      ...actionResult(before, current, action),
      ...(orphanFileCleanup && { orphanFileCleanup }),
    },
  };
}
