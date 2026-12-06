import { invalidArgument, SqlError } from '../../shared/errors.ts';
import {
  partitionField,
} from '../catalog/catalog.ts';
import type {
  IcebergSqlColumnType,
  SqlOperationOptions,
} from '../catalog/catalog.ts';
import type { IcebergSqlPrimitive } from '../catalog/catalog-primitives.ts';
import type { SqlConstraintEdit } from '../catalog/catalog-v4.ts';
import { partitionFields } from '../table-metadata.ts';
import { snapshotSelection } from '../scan/snapshot-selection.ts';
import type {
  IcebergPartitionField,
  IcebergSnapshotMetadata,
} from '../table-metadata.ts';
import type { IcebergScanTable } from '../../table-source/source.ts';
import { requireValue } from '../../shared/require-value.ts';
import type { AlterTableStatement, Expr } from '../../parser/ast.ts';
import { sameIdentifier } from '../../parser/identifiers.ts';
import { uniqueMatch } from '../../shared/unique-match.ts';
import type { SqlRow } from '../../values/values.ts';
import {
  minimumIcebergFormatVersion,
} from '../format-version.ts';
import type { UpgradeableIcebergFormatVersion } from '../format-version.ts';
import { runV4TableAction } from './table-command-v4.ts';
import type { TableAction } from './table-command-procedures.ts';
export type { TableAction } from './table-command-procedures.ts';
export { resolveProcedure } from './table-command-procedures.ts';

export type SchemaEditor = {
  addColumn(
    name: string,
    type: IcebergSqlColumnType,
    options?: {
      required?: boolean;
      doc?: string | undefined;
      defaultValue?: unknown;
    },
  ): unknown;
  renameColumn(name: string, next: string): unknown;
  deleteColumn(name: string): unknown;
  setIdentifierFields?(fields: readonly string[]): unknown;
  updateColumnDefault?(name: string, value: unknown): unknown;
  updateColumn?(name: string, type: IcebergSqlPrimitive): unknown;
  makeColumnOptional?(name: string): unknown;
  allowIncompatibleChanges?(): unknown;
  requireColumn?(name: string): unknown;
};

export type SchemaEdit = (editor: SchemaEditor) => void;
export interface ExpireOptions extends SqlOperationOptions {
  olderThan?: bigint | undefined;
  retainLast?: number | undefined;
  cleanupLevel?: 'none' | 'metadata-only' | 'all' | undefined;
  cleanExpiredMetadata?: boolean | undefined;
}
export interface RemoveOrphanFilesOptions extends SqlOperationOptions {
  olderThan?: number | Date | undefined;
  location?: string | undefined;
  dryRun?: boolean | undefined;
  trustedLocation?: string | undefined;
}
export interface RemoveOrphanFilesResult {
  readonly metadataLocation: string;
  readonly candidates: readonly string[];
  readonly deleted: readonly string[];
  readonly skipped: readonly string[];
}
export type RewriteOptions = SqlOperationOptions;
export interface CompactOptions extends RewriteOptions {
  selection?: { rewriteAll?: boolean | undefined };
}
export interface IcebergTableAdmin<T> {
  upgrade?(
    formatVersion: UpgradeableIcebergFormatVersion,
    options?: SqlOperationOptions,
  ): Promise<T>;
  updateConstraints?(
    edits: readonly SqlConstraintEdit[],
    options?: SqlOperationOptions,
  ): Promise<T>;
  validateConstraints?(
    options?: SqlOperationOptions & { names?: readonly string[] },
  ): Promise<T>;
  updateSchema?(edit: SchemaEdit, options?: SqlOperationOptions): Promise<T>;
  updateProperties?(
    updates: Record<string, string>,
    removals?: readonly string[],
    options?: SqlOperationOptions,
  ): Promise<T>;
  updatePartitionSpec?(
    fields: readonly IcebergPartitionField[],
    options?: SqlOperationOptions,
  ): Promise<T>;
  createRef?(
    name: string,
    id: bigint,
    type: 'branch' | 'tag',
    ifNotExists: boolean,
    options?: SqlOperationOptions,
  ): Promise<T>;
  removeRef?(name: string, options?: SqlOperationOptions): Promise<T>;
  fastForwardBranch?(
    from: string,
    to: string,
    options?: SqlOperationOptions,
  ): Promise<T>;
  rollback?(id: bigint, options?: SqlOperationOptions): Promise<T>;
  rollbackToTime?(at: bigint, options?: SqlOperationOptions): Promise<T>;
  compact?(options?: CompactOptions): Promise<T>;
  rewriteManifests?(options?: RewriteOptions): Promise<T>;
  expireSnapshots?(options?: ExpireOptions): Promise<T>;
  removeOrphanFiles?(
    options?: RemoveOrphanFilesOptions,
  ): Promise<RemoveOrphanFilesResult>;
}

type TableEdit = AlterTableStatement['action'];
type PartitionAction = Extract<
  TableEdit,
  {
    type: 'add-partition' | 'drop-partition' | 'replace-partition';
  }
>;
type TableSchema = Pick<
  IcebergScanTable,
  'metadata' | 'schema' | 'scanColumns'
>;

function editPartitions(
  { metadata, schema }: TableSchema,
  action: PartitionAction,
): IcebergPartitionField[] {
  if (!metadata || !schema) {
    throw new SqlError(
      'INVALID_OPERATION',
      'Table metadata is required to evolve the partition spec',
    );
  }
  const current = partitionFields(metadata);
  const drop = action.type === 'add-partition' ? undefined : action.name;
  const selected = typeof drop === 'object' && drop !== null
    ? partitionField(drop, schema.fields)
    : undefined;
  const removed = uniqueMatch(current, (field) => {
    if (field.transform === 'void' || drop === undefined) {
      return false;
    }
    if (typeof drop === 'string') {
      return sameIdentifier(field.name, drop);
    }
    const sameSource = 'source-id' in field
      ? field['source-id'] === selected?.['source-id']
      : field['source-ids'].length === 1 &&
        field['source-ids'][0] === selected?.['source-id'];
    return sameSource && field.transform === selected?.transform;
  }, () => {
    const label = typeof drop === 'string'
      ? drop
      : `${drop?.transform}(${drop?.source})`;
    return new SqlError(
      'AMBIGUOUS_COLUMN', `Ambiguous partition field: ${label}`,
    );
  });
  if (drop !== undefined && !removed) {
    const label = typeof drop === 'string'
      ? drop
      : `${drop.transform}(${drop.source})`;
    throw new SqlError('COLUMN_NOT_FOUND', `Unknown partition field: ${label}`);
  }
  const fields =
    metadata['format-version'] === minimumIcebergFormatVersion
      ? current.map((field) =>
          field === removed ? { ...field, transform: 'void' } : field,
        )
      : current.filter((field) => field !== removed);
  if (action.type !== 'drop-partition') {
    fields.push(partitionField(action.field, schema.fields));
  }
  return fields;
}

function referenceSnapshot(
  metadata: IcebergSnapshotMetadata | undefined,
  version: Expr | undefined,
  parameters: SqlRow,
): bigint {
  let snapshot = metadata?.['current-snapshot-id'];
  if (version) {
    const selection = snapshotSelection(
      { kind: 'version', value: version },
      parameters,
    );
    const { ref, snapshotId } = selection;
    const versionName = 'versionName' in selection
      ? selection.versionName
      : undefined;
    if (ref === undefined) {
      snapshot = snapshotId;
      if (snapshotId !== undefined && versionName !== undefined) {
        const known = metadata?.snapshots?.some((entry) =>
          BigInt(entry['snapshot-id']) === snapshotId) ?? true;
        if (
          !known && metadata?.refs &&
          Object.hasOwn(metadata.refs, versionName)
        ) {
          snapshot = metadata.refs[versionName]?.['snapshot-id'];
        }
      }
    } else if (ref !== 'main') {
      const refs = metadata?.refs;
      snapshot =
        refs && Object.hasOwn(refs, ref)
          ? refs[ref]?.['snapshot-id']
          : undefined;
    }
  }
  if (snapshot == null || BigInt(snapshot) === -1n) {
    throw invalidArgument('Choose an existing snapshot for the new reference');
  }
  return BigInt(snapshot);
}

type TableAdminProvider<Result> = IcebergTableAdmin<Result> & TableSchema;

function runEditAction<Result>(
  table: TableAdminProvider<Result>,
  action: TableAction,
  parameters: SqlRow,
  signal?: AbortSignal,
): Promise<Result | TableAdminProvider<Result>> | undefined {
  const options = { signal };
  let result: Promise<Result> | undefined;
  switch (action.type) {
    case 'add-partition':
    case 'drop-partition':
    case 'replace-partition':
      result = table.updatePartitionSpec?.(
        editPartitions(table, action),
        options,
      );
      break;
    case 'create-ref':
      result = table.createRef?.(
        action.name,
        referenceSnapshot(table.metadata, action.version, parameters),
        action.ref,
        action.ifNotExists,
        options,
      );
      break;
    case 'drop-ref': {
      const ref = table.metadata?.refs?.[action.name];
      if (ref && ref.type !== action.ref) {
        throw invalidArgument(
          `Cannot drop ${action.ref} ${action.name}: it is a ${ref.type}`,
        );
      }
      if (!ref && action.ifExists) {
        return Promise.resolve(table);
      }
      result = table.removeRef?.(action.name, options);
      break;
    }
    case 'set-properties':
      result = table.updateProperties?.(action.properties, [], options);
      break;
    default:
      return undefined;
  }
  return result;
}

function runProcedureAction<Result>(
  table: TableAdminProvider<Result>,
  action: TableAction,
  signal?: AbortSignal,
): Promise<Result | RemoveOrphanFilesResult> | undefined {
  const options = { signal };
  switch (action.type) {
    case 'fast-forward':
      return table.fastForwardBranch?.(action.branch, action.to, options);
    case 'rollback':
      return table.rollback?.(action.id, options);
    case 'rollback-to-time':
      return table.rollbackToTime?.(action.at, options);
    case 'compact':
      return table.compact?.({
        signal,
        selection: { rewriteAll: action.rewriteAll },
      });
    case 'rewrite-manifests':
      return table.rewriteManifests?.(options);
    case 'expire':
      return table.expireSnapshots?.({ ...action.options, signal });
    case 'remove-orphan-files':
      return table.removeOrphanFiles?.({ ...action.options, signal });
    default:
      return undefined;
  }
}

export function runTableAction<Result>(
  table: TableAdminProvider<Result>,
  action: Extract<TableAction, { type: 'remove-orphan-files' }>,
  parameters: SqlRow,
  signal?: AbortSignal,
): Promise<RemoveOrphanFilesResult>;
export function runTableAction<Result>(
  table: TableAdminProvider<Result>,
  action: Exclude<TableAction, { type: 'remove-orphan-files' }>,
  parameters: SqlRow,
  signal?: AbortSignal,
): Promise<Result | TableAdminProvider<Result>>;
export function runTableAction<Result>(
  table: TableAdminProvider<Result>,
  action: TableAction,
  parameters: SqlRow,
  signal?: AbortSignal,
): Promise<Result | TableAdminProvider<Result> | RemoveOrphanFilesResult>;
export function runTableAction<Result>(
  table: TableAdminProvider<Result>,
  action: TableAction,
  parameters: SqlRow,
  signal?: AbortSignal,
): Promise<Result | TableAdminProvider<Result> | RemoveOrphanFilesResult> {
  signal?.throwIfAborted();
  const v4Action = runV4TableAction(table, action, signal);
  if (v4Action.handled) {
    return requireValue(
      v4Action.result,
      `This Iceberg table does not support ${action.type}`,
      'UNSUPPORTED_FEATURE',
    );
  }
  const result = runEditAction(table, action, parameters, signal) ??
    runProcedureAction(table, action, signal);
  return requireValue(
    result,
    `This Iceberg table does not support ${action.type}`,
    'UNSUPPORTED_FEATURE',
  );
}
