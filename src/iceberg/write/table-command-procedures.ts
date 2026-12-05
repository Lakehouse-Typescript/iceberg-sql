import { invalidArgument, SqlError } from '../../shared/errors.ts';
import type {
  AlterTableStatement,
  CallStatement,
  Expr,
  QName,
} from '../../parser/ast.ts';
import { compileExpression } from '../../expression/expression.ts';
import { maximumSigned32, signed32Bits } from '../../values/constants.ts';
import { exactInteger } from '../../values/values.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';
import {
  isUpgradeableIcebergFormatVersion,
  upgradeableIcebergFormatVersions,
} from '../format-version.ts';
import type { UpgradeableIcebergFormatVersion } from '../format-version.ts';
import { parseTableIdentifier } from '../../parser/parse.ts';
import { nameParts } from '../../session/table-references.ts';
import { requireValue } from '../../shared/require-value.ts';
import { snapshotSelection } from '../scan/snapshot-selection.ts';

type ProcedureAction =
  | { type: 'upgrade'; formatVersion: UpgradeableIcebergFormatVersion }
  | { type: 'fast-forward'; branch: string; to: string }
  | { type: 'rollback'; id: bigint }
  | { type: 'rollback-to-time'; at: bigint }
  | { type: 'compact'; rewriteAll?: boolean | undefined }
  | { type: 'rewrite-manifests' }
  | {
    type: 'expire';
    options: {
      olderThan?: bigint | undefined;
      retainLast?: number | undefined;
      cleanupLevel?: 'none' | 'metadata-only' | 'all' | undefined;
      cleanExpiredMetadata?: boolean | undefined;
    };
  }
  | {
    type: 'remove-orphan-files';
    options: {
      olderThan?: Date | undefined;
      location?: string | undefined;
      dryRun?: boolean | undefined;
    };
  };

export type TableAction = AlterTableStatement['action'] | ProcedureAction;

function nonempty(value: SqlValue | undefined, name: string): string {
  if (typeof value !== 'string' || !value.length) {
    throw invalidArgument(`Expected a string for ${name}`);
  }
  return value;
}

function bigintValue(value: SqlValue | undefined, name: string): bigint {
  try {
    if (typeof value === 'string' && /^-?\d+$/u.test(value)) {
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
  expire_snapshots: [
    'table', 'older_than', 'retain_last', 'cleanup_level',
    'clean_expired_metadata',
  ],
  remove_orphan_files: ['table', 'older_than', 'location', 'dry_run'],
};

type ProcedureName = keyof typeof procedureArguments;

function isProcedure(name: string): name is ProcedureName {
  return Object.hasOwn(procedureArguments, name);
}

type ProcedureArgument = { expression: Expr; value: SqlValue };
type ValueOf = (key: string) => SqlValue | undefined;
type TimeOf = (key: string) => bigint | undefined;

function expireAction(value: ValueOf, time: TimeOf): ProcedureAction {
  const retain = value('retain_last');
  const cleanup = value('cleanup_level');
  const cleanExpiredMetadata = value('clean_expired_metadata');
  const retainLast = retain === undefined
    ? undefined
    : Number(bigintValue(retain, 'retain_last'));
  if (
    retainLast !== undefined &&
    (!Number.isSafeInteger(retainLast) || retainLast < 1 ||
      retainLast > maximumSigned32)
  ) {
    throw invalidArgument(
      `retain_last must be a positive ${signed32Bits}-bit integer`,
    );
  }
  if (
    cleanup !== undefined && cleanup !== 'none' &&
    cleanup !== 'metadata-only' && cleanup !== 'all'
  ) {
    throw invalidArgument(
      'cleanup_level must be none, metadata-only, or all',
    );
  }
  if (
    cleanExpiredMetadata !== undefined &&
    typeof cleanExpiredMetadata !== 'boolean'
  ) {
    throw invalidArgument('Expected a boolean for clean_expired_metadata');
  }
  return {
    type: 'expire',
    options: {
      olderThan: time('older_than'),
      retainLast,
      cleanupLevel: cleanup === undefined ? 'all' : cleanup,
      ...(cleanExpiredMetadata !== undefined && { cleanExpiredMetadata }),
    },
  };
}

function removeOrphansAction(value: ValueOf, time: TimeOf): ProcedureAction {
  const location = value('location');
  const dryRun = value('dry_run');
  const cutoff = time('older_than');
  const milliseconds = cutoff === undefined ? undefined : Number(cutoff);
  const olderThan = milliseconds === undefined
    ? undefined
    : new Date(milliseconds);
  if (location !== undefined && typeof location !== 'string') {
    throw invalidArgument('Expected a string for location');
  }
  if (location === '') {
    throw invalidArgument('Expected a non-empty string for location');
  }
  if (dryRun !== undefined && typeof dryRun !== 'boolean') {
    throw invalidArgument('Expected a boolean for dry_run');
  }
  if (
    milliseconds !== undefined &&
    (!Number.isSafeInteger(milliseconds) ||
      olderThan?.getTime() !== milliseconds)
  ) {
    throw invalidArgument(
      'older_than must be a timestamp within the supported date range',
    );
  }
  return {
    type: 'remove-orphan-files',
    options: {
      olderThan,
      location,
      dryRun: dryRun ?? false,
    },
  };
}

function procedureAction(
  name: ProcedureName,
  values: ReadonlyMap<string, ProcedureArgument>,
  time: TimeOf,
): ProcedureAction {
  const value: ValueOf = (key) => values.get(key)?.value;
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
    case 'expire_snapshots':
      return expireAction(value, time);
    case 'remove_orphan_files':
      return removeOrphansAction(value, time);
  }
}

export function resolveProcedure(
  { procedure, args }: CallStatement,
  parameters: SqlRow,
): { target: QName; action: ProcedureAction; catalog?: string | undefined } {
  const path = nameParts(procedure);
  const name = identifierKey(procedure.name);
  if (
    path.length > 3 ||
    (path.length > 1 && !sameIdentifier(path.at(-2), 'system')) ||
    !isProcedure(name)
  ) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      `Unknown Iceberg procedure: ${path.join('.')}`,
    );
  }
  const allowed: readonly string[] = procedureArguments[name];
  const named = args.some(({ name }) => name !== undefined);
  if (named && args.some(({ name }) => name === undefined)) {
    throw invalidArgument('Use either positional or named procedure arguments');
  }
  const values = new Map<string, ProcedureArgument>();
  args.forEach(({ name, value: expression }, index) => {
    const key = name === undefined ? allowed[index] : identifierKey(name);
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
  const time: TimeOf = (key) => {
    const entry = values.get(key);
    if (!entry) {
      return;
    }
    const result = snapshotSelection(
      { kind: 'timestamp', value: entry.expression },
      parameters,
    );
    return requireValue(result.asOf, 'Missing snapshot time');
  };
  const action = procedureAction(name, values, time);
  return { target, action, catalog };
}
import { identifierKey, sameIdentifier } from '../../parser/identifiers.ts';
