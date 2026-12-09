import { SqlError } from '../../shared/errors.ts';
import { partitionFields } from '../table-metadata.ts';
import type {
  AppendRequest,
  IcebergField,
} from '../../table-source/source.ts';
import type { IcebergAppendTable } from './writable-table-source.ts';

export function validatePartitionOverwrite(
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
): void {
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
