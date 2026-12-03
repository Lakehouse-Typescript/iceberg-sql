import { invalidArgument, SqlError } from '../../shared/errors.ts';
import {
  partitionField,
} from '../catalog/catalog.ts';
import { nameParts } from '../../session/table-references.ts';
import type {
  IcebergSqlColumnType,
  SqlOperationOptions,
} from '../catalog/catalog.ts';
import type { IcebergSqlPrimitive } from '../catalog/catalog-primitives.ts';
import type { SqlConstraintEdit } from '../catalog/catalog-v4.ts';
import { compileExpression } from '../../expression/expression.ts';
import { partitionFields } from '../table-metadata.ts';
import { snapshotSelection } from '../scan/snapshot-selection.ts';
import type {
  IcebergPartitionField,
  IcebergSnapshotMetadata,
} from '../table-metadata.ts';
import type { IcebergScanTable } from '../../table-source/source.ts';
import { requireValue } from '../../shared/require-value.ts';
import type {
  AlterTableStatement,
  CallStatement,
  Expr,
  QName,
} from '../../parser/ast.ts';
import { parseTableIdentifier } from '../../parser/parse.ts';
import { sameIdentifier } from '../../parser/identifiers.ts';
import { exactInteger } from '../../values/values.ts';
import { maximumSigned32, signed32Bits } from '../../values/constants.ts';
import {
  isUpgradeableIcebergFormatVersion,
  minimumIcebergFormatVersion,
  upgradeableIcebergFormatVersions,
} from '../format-version.ts';
import type { UpgradeableIcebergFormatVersion } from '../format-version.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';
import { runV4TableAction } from './table-command-v4.ts';

type SchemaEditor = {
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
}
export interface RemoveOrphanFilesOptions extends SqlOperationOptions {
  olderThan?: bigint | undefined;
  location?: string | undefined;
  dryRun?: boolean | undefined;
  trustedLocation?: string | undefined;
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
  ): Promise<T>;
}

type TableEdit = AlterTableStatement['action'];
type ProcedureAction =
  | { type: 'upgrade'; formatVersion: UpgradeableIcebergFormatVersion }
  | { type: 'fast-forward'; branch: string; to: string }
  | { type: 'rollback'; id: bigint }
  | { type: 'rollback-to-time'; at: bigint }
  | { type: 'compact'; rewriteAll?: boolean | undefined }
  | { type: 'rewrite-manifests' }
  | { type: 'expire'; options: ExpireOptions }
  | { type: 'remove-orphan-files'; options: RemoveOrphanFilesOptions };

export type TableAction = TableEdit | ProcedureAction;

function nonempty(value: SqlValue | undefined, name: string): string {
  if (typeof value !== 'string' || !value.length) {
    throw invalidArgument(`Expected a string for ${name}`);
  }
  return value;
}

function bigintValue(value: SqlValue | undefined, name: string): bigint {
  try {
    if (typeof value === 'string' && /^-?\d+$/.test(value)) {
      return BigInt(value);
    }
    if (value !== undefined) {
      return exactInteger(value);
    }
  } catch (error) {
    throw invalidArgument(`Expected an integer for ${name}`, { cause: error });
  }
  throw invalidArgument(`Expected an integer for ${name}`);
}

const procedureArguments = {
  upgrade_table: ['table', 'format_version'],
  fast_forward: ['table', 'branch', 'to'],
  rollback_to_snapshot: ['table', 'snapshot_id'],
  rollback_to_timestamp: ['table', 'timestamp'],
  rewrite_data_files: ['table', 'rewrite_all'],
  rewrite_manifests: ['table'],
  expire_snapshots: ['table', 'older_than', 'retain_last'],
  remove_orphan_files: ['table', 'older_than', 'location', 'dry_run'],
};

function isProcedure(name: string): name is keyof typeof procedureArguments {
  return Object.hasOwn(procedureArguments, name);
}

type ProcedureArgument = { expression: Expr; value: SqlValue };

function procedureAction(
  name: keyof typeof procedureArguments,
  values: ReadonlyMap<string, ProcedureArgument>,
  time: (key: string) => bigint | undefined,
): ProcedureAction {
  const value = (key: string) => values.get(key)?.value;
  switch (name) {
    case 'upgrade_table': {
      const formatVersion = Number(
        bigintValue(value('format_version'), 'format_version'),
      );
      if (!isUpgradeableIcebergFormatVersion(formatVersion)) {
        throw invalidArgument(
          'Unsupported format_version; use one of ' +
            upgradeableIcebergFormatVersions.join(', '),
        );
      }
      return { type: 'upgrade', formatVersion };
    }
    case 'fast_forward':
      return {
        type: 'fast-forward',
        branch: nonempty(value('branch'), 'branch'),
        to: nonempty(value('to'), 'to'),
      };
    case 'rollback_to_snapshot':
      return {
        type: 'rollback',
        id: bigintValue(value('snapshot_id'), 'snapshot_id'),
      };
    case 'rollback_to_timestamp': {
      const at = time('timestamp');
      if (at === undefined) {
        throw invalidArgument('Expected timestamp for rollback_to_timestamp');
      }
      return { type: 'rollback-to-time', at };
    }
    case 'rewrite_data_files': {
      const rewriteAll = value('rewrite_all');
      if (rewriteAll !== undefined && typeof rewriteAll !== 'boolean') {
        throw invalidArgument('Expected a boolean for rewrite_all');
      }
      return { type: 'compact', rewriteAll };
    }
    case 'rewrite_manifests':
      return { type: 'rewrite-manifests' };
    case 'expire_snapshots': {
      const retain = value('retain_last');
      const retainLast =
        retain === undefined
          ? undefined
          : Number(bigintValue(retain, 'retain_last'));
      if (
        retainLast !== undefined &&
        (!Number.isSafeInteger(retainLast) ||
          retainLast < 1 ||
          retainLast > maximumSigned32)
      ) {
        throw invalidArgument(
          `retain_last must be a positive ${signed32Bits}-bit integer`,
        );
      }
      return {
        type: 'expire',
        options: { olderThan: time('older_than'), retainLast },
      };
    }
    case 'remove_orphan_files': {
      const location = value('location');
      const dryRun = value('dry_run');
      if (location !== undefined && typeof location !== 'string') {
        throw invalidArgument('Expected a string for location');
      }
      if (location === '') {
        throw invalidArgument('Expected a non-empty string for location');
      }
      if (dryRun !== undefined && typeof dryRun !== 'boolean') {
        throw invalidArgument('Expected a boolean for dry_run');
      }
      return {
        type: 'remove-orphan-files',
        options: {
          olderThan: time('older_than'),
          location,
          dryRun: dryRun ?? false,
        },
      };
    }
  }
}

export function resolveProcedure(
  { procedure, args }: CallStatement,
  parameters: SqlRow,
): { target: QName; action: ProcedureAction; catalog?: string | undefined } {
  const path = nameParts(procedure);
  if (
    path.length > 3 ||
    (path.length > 1 && path.at(-2) !== 'system') ||
    !isProcedure(procedure.name)
  ) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      `Unknown Iceberg procedure: ${path.join('.')}`,
    );
  }
  const name = procedure.name;
  const allowed: readonly string[] = procedureArguments[name];
  const named = args.some(({ name }) => name !== undefined);
  if (named && args.some(({ name }) => name === undefined)) {
    throw invalidArgument('Use either positional or named procedure arguments');
  }
  const values = new Map<string, ProcedureArgument>();
  args.forEach(({ name, value: expression }, index) => {
    const key = name ?? allowed[index];
    if (key === undefined || !allowed.includes(key) || values.has(key)) {
      throw invalidArgument(
        `Unexpected or repeated procedure argument: ${key ?? index + 1}`,
      );
    }
    values.set(key, {
      expression,
      value: compileExpression(expression, { columns: [], parameters })([]),
    });
  });
  let target = parseTableIdentifier(
    nonempty(values.get('table')?.value, 'table'),
  );
  const catalog = path.length === 3 ? path[0] : undefined;
  if (catalog) {
    const table = nameParts(target);
    table.unshift(catalog);
    const name = requireValue(table.pop(), 'Missing table identifier');
    target = { name, schema: table.join('.'), path: table };
  }
  const time = (key: string): bigint | undefined => {
    const entry = values.get(key);
    if (!entry) {
      return;
    }
    const result = snapshotSelection(
      { kind: 'timestamp', value: entry.expression },
      parameters,
    );
    const date = requireValue(result.asOf, 'Missing snapshot time');
    return date;
  };
  const action = procedureAction(name, values, time);
  return { target, action, catalog };
}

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
  const matches = current.filter(
    ({ name, transform }) => sameIdentifier(name, drop) && transform !== 'void',
  );
  if (matches.length > 1) {
    throw new SqlError(
      'AMBIGUOUS_COLUMN', `Ambiguous partition field: ${drop}`,
    );
  }
  const [removed] = matches;
  if (drop !== undefined && !removed) {
    throw new SqlError('COLUMN_NOT_FOUND', `Unknown partition field: ${drop}`);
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
    const { ref, snapshotId } = snapshotSelection(
      { kind: 'version', value: version },
      parameters,
    );
    if (ref === undefined) {
      snapshot = snapshotId;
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

export function runTableAction<T>(
  table: IcebergTableAdmin<T> & TableSchema,
  action: TableAction,
  parameters: SqlRow,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const v4Action = runV4TableAction(table, action, signal);
  if (v4Action.handled) {
    return requireValue(
      v4Action.result,
      `This Iceberg table does not support ${action.type}`,
      'UNSUPPORTED_FEATURE',
    );
  }
  const options = { signal };
  let result: Promise<T> | undefined;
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
    case 'set-properties':
      result = table.updateProperties?.(action.properties, [], options);
      break;
    case 'fast-forward':
      result = table.fastForwardBranch?.(action.branch, action.to, options);
      break;
    case 'rollback':
      result = table.rollback?.(action.id, options);
      break;
    case 'rollback-to-time':
      result = table.rollbackToTime?.(action.at, options);
      break;
    case 'compact':
      result = table.compact?.({
        signal,
        selection: { rewriteAll: action.rewriteAll },
      });
      break;
    case 'rewrite-manifests':
      result = table.rewriteManifests?.(options);
      break;
    case 'expire':
      result = table.expireSnapshots?.({ ...action.options, signal });
      break;
    case 'remove-orphan-files':
      result = table.removeOrphanFiles?.({ ...action.options, signal });
      break;
  }
  return requireValue(
    result,
    `This Iceberg table does not support ${action.type}`,
    'UNSUPPORTED_FEATURE',
  );
}
