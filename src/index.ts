export {
  namedRows, type NamedRow, type NamedRowOf, type NamedRowOptions,
  type NamedRowSource,
} from './session/named-rows.ts';
export { SqlSession } from './session/session.ts';
export type {
  QueryBatchOptions, QueryBatchStream,
} from './session/session-stream.ts';
export type {
  DdlResult,
  ExecuteResult,
  ExecuteOptions,
  QueryExecutionOptions,
  QueryOptions,
  QueryPreview,
  QueryPreviewOptions,
  QueryResult,
  QueryStream,
  ReadOptions,
  WriteResult,
} from './session/session.ts';
export type { RegisterTableResult } from './session/session-register-table.ts';
export type { PlanStep } from './query-plan/plan.ts';
export type { AnalyzedPlanStep } from './runtime/profile.ts';
export type { ScanTelemetry } from './table-source/source.ts';
export { columnVector, memorySource, memoryTable } from
  './table-source/source.ts';
export { icebergSource } from './iceberg/scan/table-source.ts';
export type {
  AppendRequest,
  AppendResult,
  Column,
  ColumnVector,
  CountRequest,
  IcebergColumn,
  IcebergColumnBatch,
  IcebergCountOptions,
  IcebergField,
  IcebergScanOptions,
  IcebergScanTable,
  IcebergSnapshotSelection,
  IcebergSourceOptions,
  MutationResult,
  ScanRequest,
  SqlColumnBatch,
  TableCommandResult,
  TableProvider,
  TableProviderOptimizationCapabilities,
  TableProviderSnapshotCapabilities,
  TableProviderWithCapabilities,
  TableProviderWriteCapabilities,
  IcebergTableProvider,
  WritableIcebergTableProvider,
} from './table-source/source.ts';
export type {
  IcebergPredicate,
  ScanPredicate,
} from './table-source/scan-predicate.ts';
export type {
  IcebergChange,
  IcebergRangeRead,
  IcebergRangeScanOptions,
} from './table-source/source.ts';
export type {
  IcebergFieldType,
  IcebergNestedType,
} from './table-source/source.ts';
export type {
  IcebergMetadataTable,
} from './iceberg/scan/metadata-table-source.ts';
export type {
  IcebergSchema, IcebergSnapshotMetadata,
} from './iceberg/table-metadata.ts';
export {
  icebergLocalCatalog, icebergRestCatalog,
} from './iceberg/catalog/catalog.ts';
export type {
  IcebergLocalCatalog,
  IcebergLocalTableDefinitionOptions,
  IcebergRestCatalog,
  Listing,
  CreateNamespace,
  AppendDraft,
  PublishedTable,
  SqlCatalog,
  SqlCatalogTable,
  SqlCatalogView,
  SqlCatalogViewMetadata,
  SqlViewDefinition,
  SqlOperationOptions,
  SqlDropTableOptions,
  SqlReplacePartitionsOptions,
  SqlWriteOptions,
  SqlConstraintEdit,
  SqlConstraintInput,
  SqlTableDefinition,
  SqlTableIdentifier,
  IcebergSqlColumnType,
  IcebergSqlField,
} from './iceberg/catalog/catalog.ts';
export {
  writableIcebergSource,
} from './iceberg/write/writable-table-source.ts';
export { toIcebergValues } from './iceberg/write/result-values.ts';
export type {
  IcebergAppendTable,
} from './iceberg/write/writable-table-source.ts';
export type {
  IcebergRow,
  IcebergValue,
  WritableIcebergSourceOptions,
} from './iceberg/write/writable-table-source.ts';
export type {
  IcebergTableAdmin,
  RemoveOrphanFilesOptions,
  RemoveOrphanFilesResult,
  ExpireOptions,
  RewriteOptions,
  CompactOptions,
  SqlSchemaEdit,
  SchemaEditor,
} from './iceberg/write/table-command.ts';
export type { TableAction } from './table-action.ts';
export type {
  IcebergFormatVersion,
  UpgradeableIcebergFormatVersion,
} from './iceberg/format-version.ts';
export type { IcebergPartitionField } from './iceberg/table-metadata.ts';
export type {
  IcebergSqlPrimitive,
} from './iceberg/catalog/catalog-primitives.ts';
export type {
  MutationRequest,
  RowAction,
  RowPatch,
} from './session/mutation.ts';
export type {
  IcebergMutationTable,
  NativeMergeOptions,
  NativeMergeAction,
  NativePositionDelete,
  NativeRow,
  NativeUpdate,
} from './iceberg/write/row-mutations.ts';
export {
  getSqlErrorCode, SqlError, SqlSyntaxError, SqlWriteModeError,
} from './shared/errors.ts';
export type { SqlErrorCode } from './shared/errors.ts';
export { SqlLimitError, validateSqlLimits } from './runtime/limits.ts';
export type {
  SqlLimits, SqlLimitSnapshot, SqlSessionOptions,
} from './runtime/limits.ts';
export {
  binary, date, decimal, file, formatDate, formatDecimal, time,
} from './values/values.ts';
export type {
  Decimal,
  SqlBinary,
  SqlGeometry,
  SqlGeography,
  SqlFile,
  SqlDate,
  SqlTime,
  SqlVariant,
  SqlList,
  SqlMap,
  SqlRow,
  SqlStruct,
  SqlType,
  SqlValue,
} from './values/values.ts';
export { formatTimestamp, timestamp } from './values/timestamp.ts';
export { geography, geometry } from './values/spatial.ts';
export type { SqlTimestamp } from './values/timestamp.ts';
export { formatInterval, interval } from './values/interval.ts';
export type { SqlInterval, SqlIntervalType } from './values/interval.ts';
export { isSqlError, isSqlLimitError } from './error-definitions.ts';
export type { SqlLimitName, SqlLimitUnit } from './error-definitions.ts';
