import type {
  PublishedTable,
  SqlCatalogTable,
  SqlOperationOptions,
  SqlTableIdentifier,
} from './catalog.ts';
import type {
  IcebergPartitionField,
} from '../table-metadata.ts';
import type {
  RemoveOrphanFilesOptions,
  RemoveOrphanFilesResult,
} from '../write/table-command.ts';
import type {
  IcebergRestCatalog,
  IcebergRestTable,
} from './catalog-rest-types.ts';

type CountedDelete = NonNullable<IcebergRestTable['deleteWhereWithCount']>;

type WriteMethod =
  | 'append'
  | 'replacePartitions'
  | 'deleteWhere'
  | 'deletePositions'
  | 'updateWhere'
  | 'mergeInto'
  | 'updateSchema'
  | 'updateProperties'
  | 'updateConstraints'
  | 'validateConstraints'
  | 'upgrade'
  | 'updatePartitionSpec'
  | 'createRef'
  | 'removeRef'
  | 'fastForwardBranch'
  | 'rollback'
  | 'rollbackToTime'
  | 'compact'
  | 'rewriteManifests'
  | 'expireSnapshots'
  | 'removeOrphanFiles';

type CatalogWrite<Args extends unknown[]> = (
  id: SqlTableIdentifier,
  ...args: Args
) => Promise<PublishedTable>;

type TableArgs<Method> =
  Method extends CatalogWrite<infer Args> ? Args : never;

export type WrappedTable = SqlCatalogTable & {
  readonly supportsUnmatchedNullMergeKeys?: boolean | undefined;
  readonly supportsEqualSignedZeroMergeKeys?: boolean | undefined;
  readonly supportsBranchWrites?: boolean | undefined;
} & {
  [Key in Exclude<WriteMethod, 'removeOrphanFiles'>]?: (
    ...args: TableArgs<IcebergRestCatalog[Key]>
  ) => Promise<WrappedTable>;
} & {
  deleteWhereWithCount?: (
    ...args: Parameters<CountedDelete>
  ) => Promise<{ table: WrappedTable; rowsAffected: bigint }>;
  removeOrphanFiles?: (
    options?: RemoveOrphanFilesOptions,
  ) => Promise<RemoveOrphanFilesResult>;
};

type AfterWrite = (write: Promise<unknown>) => Promise<WrappedTable>;
type BoundWrite<Args extends unknown[]> = (
  ...args: Args
) => Promise<WrappedTable>;
type DirectTableWrite<Args extends unknown[]> = (
  this: IcebergRestTable,
  ...args: Args
) => Promise<unknown>;

function bindCatalog<Args extends unknown[]>(
  catalog: IcebergRestCatalog,
  id: SqlTableIdentifier,
  after: AfterWrite,
  read: () => CatalogWrite<Args> | undefined,
): BoundWrite<Args> | undefined {
  const operation = read();
  if (!operation) {
    return;
  }
  return (...args) =>
    after(Promise.resolve().then(() => operation.call(catalog, id, ...args)));
}

function bindTable<Args extends unknown[]>(
  original: IcebergRestTable,
  read: () => DirectTableWrite<Args> | undefined,
  after: AfterWrite,
): BoundWrite<Args> | undefined {
  const operation = read();
  if (!operation) {
    return;
  }
  return (...args) =>
    after(Promise.resolve().then(() => operation.apply(original, args)));
}

function bindTableOrCatalog<Args extends unknown[]>(
  catalog: IcebergRestCatalog,
  id: SqlTableIdentifier,
  original: IcebergRestTable,
  after: AfterWrite,
  directRead: () => DirectTableWrite<Args> | undefined,
  read: () => CatalogWrite<Args> | undefined,
): BoundWrite<Args> | undefined {
  return bindTable(original, directRead, after) ??
    bindCatalog(catalog, id, after, read);
}

function partitionWriter(
  catalog: IcebergRestCatalog,
  id: SqlTableIdentifier,
  original: IcebergRestTable,
  after: AfterWrite,
  currentPartitionSpecId: () => number,
): BoundWrite<[
  readonly IcebergPartitionField[],
  SqlOperationOptions?,
]> | undefined {
  const direct = bindTable<[
    readonly IcebergPartitionField[],
    SqlOperationOptions?,
  ]>(original, () => original.updatePartitionSpec, after);
  if (direct) {
    return direct;
  }
  const update = catalog.updatePartitionSpec;
  if (!update) {
    return;
  }
  return (fields, settings) =>
    after(Promise.resolve().then(() => update.call(catalog, id, fields, {
      ...settings,
      expectedSpecId: currentPartitionSpecId(),
    })));
}

function orphanFileCleaner(
  catalog: IcebergRestCatalog,
  id: SqlTableIdentifier,
  original: IcebergRestTable,
): ((options?: RemoveOrphanFilesOptions) =>
  Promise<RemoveOrphanFilesResult>) | undefined {
  const tableCleanup = original.removeOrphanFiles;
  if (tableCleanup) {
    return (options) => tableCleanup.call(original, options);
  }
  const catalogCleanup = catalog.removeOrphanFiles;
  if (!catalogCleanup) {
    return;
  }
  return (options) => catalogCleanup.call(catalog, id, options);
}

function bindOperations(
  catalog: IcebergRestCatalog,
  id: SqlTableIdentifier,
  original: IcebergRestTable,
  after: AfterWrite,
  currentPartitionSpecId: () => number,
) {
  const bind = <Args extends unknown[]>(
    directRead: () => DirectTableWrite<Args> | undefined,
    read: () => CatalogWrite<Args> | undefined,
  ) =>
    bindTableOrCatalog(
      catalog, id, original, after, directRead, read,
    );
  return {
    append: bind(() => original.append, () => catalog.append),
    replacePartitions: bind(
      () => original.replacePartitions,
      () => catalog.replacePartitions,
    ),
    deleteWhere: bind(() => original.deleteWhere, () => catalog.deleteWhere),
    deletePositions: bind(
      () => original.deletePositions,
      () => catalog.deletePositions,
    ),
    updateWhere: bind(() => original.updateWhere, () => catalog.updateWhere),
    mergeInto: bind(() => original.mergeInto, () => catalog.mergeInto),
    updateSchema: bind(() => original.updateSchema, () => catalog.updateSchema),
    updateProperties: bind(
      () => original.updateProperties,
      () => catalog.updateProperties,
    ),
    updateConstraints: bind(
      () => original.updateConstraints,
      () => catalog.updateConstraints,
    ),
    validateConstraints: bind(
      () => original.validateConstraints,
      () => catalog.validateConstraints,
    ),
    upgrade: bind(() => original.upgrade, () => catalog.upgrade),
    updatePartitionSpec: partitionWriter(
      catalog, id, original, after, currentPartitionSpecId,
    ),
    createRef: bind(() => original.createRef, () => catalog.createRef),
    removeRef: bind(() => original.removeRef, () => catalog.removeRef),
    fastForwardBranch: bind(
      () => original.fastForwardBranch,
      () => catalog.fastForwardBranch,
    ),
    rollback: bind(() => original.rollback, () => catalog.rollback),
    rollbackToTime: bind(
      () => original.rollbackToTime,
      () => catalog.rollbackToTime,
    ),
    compact: bind(() => original.compact, () => catalog.compact),
    rewriteManifests: bind(
      () => original.rewriteManifests,
      () => catalog.rewriteManifests,
    ),
    expireSnapshots: bind(
      () => original.expireSnapshots,
      () => catalog.expireSnapshots,
    ),
    removeOrphanFiles: orphanFileCleaner(catalog, id, original),
  };
}

type BoundOperations = ReturnType<typeof bindOperations>;

function mutationWrites(operations: BoundOperations) {
  const {
    append,
    replacePartitions,
    deleteWhere,
    deletePositions,
    updateWhere,
  } = operations;
  return {
    ...(append && { append }),
    ...(replacePartitions && { replacePartitions }),
    ...(deleteWhere && { deleteWhere }),
    ...(deletePositions && { deletePositions }),
    ...(updateWhere && { updateWhere }),
  };
}

function mergeWrite(
  catalog: IcebergRestCatalog,
  original: IcebergRestTable,
  operations: BoundOperations,
) {
  const mergeInto = operations.mergeInto;
  if (!mergeInto) {
    return {};
  }
  return {
    mergeInto,
    supportsUnmatchedNullMergeKeys: original.mergeInto
      ? original.supportsUnmatchedNullMergeKeys ?? true
      : catalog.supportsUnmatchedNullMergeKeys,
    supportsEqualSignedZeroMergeKeys: original.mergeInto
      ? original.supportsEqualSignedZeroMergeKeys
      : catalog.supportsEqualSignedZeroMergeKeys,
  };
}

function schemaWrites(operations: BoundOperations) {
  const {
    updateSchema, updateProperties, updateConstraints, validateConstraints,
    upgrade, updatePartitionSpec,
  } = operations;
  return {
    ...(updateSchema && { updateSchema }),
    ...(updateProperties && { updateProperties }),
    ...(updateConstraints && { updateConstraints }),
    ...(validateConstraints && { validateConstraints }),
    ...(upgrade && { upgrade }),
    ...(updatePartitionSpec && { updatePartitionSpec }),
  };
}

function referenceWrites(operations: BoundOperations) {
  const {
    createRef, removeRef, fastForwardBranch, rollback, rollbackToTime,
    compact, rewriteManifests, expireSnapshots, removeOrphanFiles,
  } = operations;
  return {
    ...(createRef && { createRef }),
    ...(removeRef && { removeRef }),
    ...(fastForwardBranch && { fastForwardBranch }),
    ...(rollback && { rollback }),
    ...(rollbackToTime && { rollbackToTime }),
    ...(compact && { compact }),
    ...(rewriteManifests && { rewriteManifests }),
    ...(expireSnapshots && { expireSnapshots }),
    ...(removeOrphanFiles && { removeOrphanFiles }),
  };
}

export function wrapWrites(
  catalog: IcebergRestCatalog,
  id: SqlTableIdentifier,
  original: IcebergRestTable,
  currentPartitionSpecId: () => number,
  after: AfterWrite,
): Omit<WrappedTable, keyof SqlCatalogTable> {
  const operations = bindOperations(
    catalog, id, original, after, currentPartitionSpecId,
  );
  const counted = original.deleteWhereWithCount;
  return {
    ...(counted && {
      async deleteWhereWithCount(...args: Parameters<CountedDelete>) {
        const { table, rowsAffected } = await counted.call(original, ...args);
        return { table: await after(Promise.resolve(table)), rowsAffected };
      },
    }),
    supportsBranchWrites: Boolean(
      operations.append || operations.replacePartitions ||
        counted || operations.deleteWhere || operations.deletePositions ||
        operations.updateWhere || operations.mergeInto,
    ),
    ...mutationWrites(operations),
    ...mergeWrite(catalog, original, operations),
    ...schemaWrites(operations),
    ...referenceWrites(operations),
  };
}
