import type {
  AppendDraft,
  CreateNamespace,
  Listing,
  PublishedTable,
  SqlCatalog,
  SqlOperationOptions,
  SqlReplacePartitionsOptions,
  SqlWriteOptions,
  SqlTableDefinition,
  SqlTableIdentifier,
} from './catalog.ts';
import type { IcebergRow } from '../write/writable-table-source.ts';
import type {
  NativeMergeOptions,
  NativePositionDelete,
  NativeRow,
  NativeUpdate,
} from '../write/row-mutations.ts';
import type { IcebergMetadataTable } from '../scan/metadata-table-source.ts';
import type { IcebergPredicate } from '../../table-source/scan-predicate.ts';
import type {
  IcebergChange,
  IcebergRangeScanOptions,
  IcebergSnapshotSelection,
} from '../../table-source/source.ts';
import type { UpgradeableIcebergFormatVersion } from '../format-version.ts';
import type { IcebergPartitionField } from '../table-metadata.ts';
import type {
  CompactOptions,
  ExpireOptions,
  RemoveOrphanFilesOptions,
  RewriteOptions,
  SchemaEdit,
} from '../write/table-command.ts';
import type { SqlConstraintEdit } from './catalog-v4.ts';

type MetadataOptions = IcebergSnapshotSelection & SqlOperationOptions;

export interface IcebergRestCatalog
  extends Omit<
    SqlCatalog,
    'listNamespaces' | 'listTables' | 'createNamespace' | 'dropTable'
  > {
  readonly supportsUnmatchedNullMergeKeys?: boolean | undefined;
  listNamespaces(
    parent: readonly string[],
    pageSize?: number,
    options?: SqlOperationOptions,
  ): Listing<readonly string[]>;
  listTables(
    namespace: readonly string[],
    options?: SqlOperationOptions,
  ): Listing<SqlTableIdentifier>;
  createNamespace?: CreateNamespace;
  dropTable?(
    id: SqlTableIdentifier,
    purge?: boolean,
    options?: SqlOperationOptions,
  ): Promise<void>;
  createTransaction?(
    id: SqlTableIdentifier,
    definition: SqlTableDefinition,
    work: (transaction: AppendDraft) => Promise<void>,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  createOrReplaceTransaction?(
    id: SqlTableIdentifier,
    definition: SqlTableDefinition,
    work: (transaction: AppendDraft) => Promise<void>,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  scanMetadata?(
    id: SqlTableIdentifier,
    name: IcebergMetadataTable,
    options?: MetadataOptions,
  ): AsyncIterable<object, unknown, unknown>;
  scanAppends?(
    id: SqlTableIdentifier,
    options: IcebergRangeScanOptions,
  ): AsyncIterable<Readonly<Record<string, unknown>>, unknown, unknown>;
  scanChanges?(
    id: SqlTableIdentifier,
    options: IcebergRangeScanOptions,
  ): AsyncIterable<IcebergChange, unknown, unknown>;
  append?(
    id: SqlTableIdentifier,
    rows: AsyncIterable<IcebergRow, unknown, unknown>,
    options?: SqlWriteOptions,
  ): Promise<PublishedTable>;
  replacePartitions?(
    id: SqlTableIdentifier,
    rows: AsyncIterable<IcebergRow, unknown, unknown>,
    options?: SqlReplacePartitionsOptions,
  ): Promise<PublishedTable>;
  deleteWhere?(
    id: SqlTableIdentifier,
    where: IcebergPredicate,
    options?: SqlWriteOptions,
  ): Promise<PublishedTable>;
  deletePositions?(
    id: SqlTableIdentifier,
    positions: Iterable<NativePositionDelete, unknown, unknown>,
    options?: SqlWriteOptions,
  ): Promise<PublishedTable>;
  updateWhere?(
    id: SqlTableIdentifier,
    where: IcebergPredicate,
    update: NativeUpdate,
    options?: SqlWriteOptions & { columnFiles?: boolean },
  ): Promise<PublishedTable>;
  mergeInto?(
    id: SqlTableIdentifier,
    rows: AsyncIterable<NativeRow, unknown, unknown>,
    options: NativeMergeOptions,
  ): Promise<PublishedTable>;
  updateSchema?(
    id: SqlTableIdentifier,
    edit: SchemaEdit,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  updateProperties?(
    id: SqlTableIdentifier,
    updates: Record<string, string>,
    removals?: readonly string[],
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  updateConstraints?(
    id: SqlTableIdentifier,
    edits: readonly SqlConstraintEdit[],
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  validateConstraints?(
    id: SqlTableIdentifier,
    options?: SqlOperationOptions & { names?: readonly string[] },
  ): Promise<PublishedTable>;
  upgrade?(
    id: SqlTableIdentifier,
    formatVersion: UpgradeableIcebergFormatVersion,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  updatePartitionSpec?(
    id: SqlTableIdentifier,
    fields: readonly IcebergPartitionField[],
    options?: SqlOperationOptions & { expectedSpecId?: number },
  ): Promise<PublishedTable>;
  createRef?(
    id: SqlTableIdentifier, name: string, snapshot: bigint,
    type: 'branch' | 'tag', ifNotExists: boolean,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  removeRef?(
    id: SqlTableIdentifier, name: string,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  fastForwardBranch?(
    id: SqlTableIdentifier, from: string, to: string,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  rollback?(
    id: SqlTableIdentifier,
    snapshot: bigint,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  rollbackToTime?(
    id: SqlTableIdentifier,
    time: bigint,
    options?: SqlOperationOptions,
  ): Promise<PublishedTable>;
  compact?(
    id: SqlTableIdentifier,
    options?: CompactOptions,
  ): Promise<PublishedTable>;
  rewriteManifests?(
    id: SqlTableIdentifier,
    options?: RewriteOptions,
  ): Promise<PublishedTable>;
  expireSnapshots?(
    id: SqlTableIdentifier,
    options?: ExpireOptions,
  ): Promise<PublishedTable>;
  removeOrphanFiles?(
    id: SqlTableIdentifier,
    options?: RemoveOrphanFilesOptions,
  ): Promise<PublishedTable>;
}
