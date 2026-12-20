import { invalidArgument } from '../../shared/errors.ts';
import type {
  IcebergColumn, IcebergFieldType,
} from '../../table-source/source.ts';
import type { SqlRow } from '../../values/values.ts';
import { formatDecimal, isDecimal } from '../../values/values.ts';
import { icebergSpatialType } from '../../values/spatial.ts';
import { writeValue } from './write-values.ts';
import type { IcebergValue } from './write-values.ts';

function resultFieldType(column: IcebergColumn): IcebergFieldType {
  const physical = column.icebergFieldType ?? column.icebergType;
  if (physical) {
    return physical;
  }
  switch (column.type) {
    case 'integer': return 'int';
    case 'bigint': return 'long';
    case 'boolean':
    case 'double':
    case 'string':
    case 'date':
    case 'time':
    case 'binary':
    case 'variant':
    case 'file':
    case 'timestamp':
    case 'timestamptz': return column.type;
    default:
      throw invalidArgument(`Missing Iceberg type for column ${column.name}`);
  }
}

/** Converts a query row to Iceberg's native value representations in order. */
export function toIcebergValues(
  row: SqlRow,
  columns: readonly IcebergColumn[],
): IcebergValue[] {
  if (row.length !== columns.length) {
    throw invalidArgument('The row and column counts must match');
  }
  return columns.map((column, index) => {
    const value = row[index] ?? null;
    if (value === null) {
      return null;
    }
    if (isDecimal(value)) {
      return formatDecimal(value);
    }
    return writeValue(value, {
      name: column.name,
      type: typeof value === 'object' &&
        (value.kind === 'geometry' || value.kind === 'geography') &&
        (column.type === 'geometry' || column.type === 'geography') &&
        !column.icebergType
        ? icebergSpatialType(column.type, value.srid)
        : resultFieldType(column),
    }, column.type, column.icebergType);
  });
}
