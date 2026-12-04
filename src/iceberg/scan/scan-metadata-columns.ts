import type {
  IcebergField,
  IcebergFieldType,
  IcebergScanTable,
} from '../../table-source/source.ts';
import { icebergNestedType } from './read-values.ts';

function fieldById(
  fields: readonly IcebergField[],
  id: number,
): IcebergField | undefined {
  for (const field of fields) {
    if (field.id === id) {
      return field;
    }
    const nested = icebergNestedType(field.type);
    if (nested?.type === 'struct') {
      const match = fieldById(nested.fields, id);
      if (match) {
        return match;
      }
    }
  }
}

function schemaFields(table: IcebergScanTable): readonly IcebergField[] {
  const metadata = table.metadata;
  const current = metadata?.schemas?.find(
    (schema) => schema['schema-id'] === metadata['current-schema-id'],
  );
  return [
    ...(current ? [current.fields] : []),
    ...(metadata?.schema ? [metadata.schema.fields] : []),
    ...(table.schema ? [table.schema.fields] : []),
    ...(metadata?.schemas?.map(({ fields }) => fields) ?? []),
  ].flat();
}

function sourceType(
  table: IcebergScanTable,
  sourceId: number | undefined,
): string | undefined {
  if (sourceId === undefined) {
    return;
  }
  const fields = schemaFields(table);
  const field = fields.map((candidate) => fieldById([candidate], sourceId))
    .find((candidate) => candidate !== undefined);
  if (!field) {
    return;
  }
  return typeof field.type === 'string' ? field.type : field.type.type;
}

function partitionOutputType(
  transform: string,
  source: string | undefined,
): string | undefined {
  if (transform === 'day') {
    return 'date';
  }
  if (
    transform === 'year' || transform === 'month' || transform === 'hour' ||
    transform.startsWith('bucket[')
  ) {
    return 'int';
  }
  if (
    transform === 'identity' || transform === 'void' ||
    transform.startsWith('truncate[')
  ) {
    return source;
  }
}

function widenPartitionType(
  previous: string | undefined,
  next: string | undefined,
): string | undefined {
  if (next === undefined || next === 'unknown') {
    return previous;
  }
  if (previous === undefined || previous === 'unknown' || previous === next) {
    return next;
  }
  if ((previous === 'int' && next === 'long') ||
    (previous === 'long' && next === 'int')) {
    return 'long';
  }
  if ((previous === 'float' && next === 'double') ||
    (previous === 'double' && next === 'float')) {
    return 'double';
  }
  const oldDecimal = /^decimal\((\d+),(\d+)\)$/.exec(previous);
  const newDecimal = /^decimal\((\d+),(\d+)\)$/.exec(next);
  if (
    oldDecimal?.[1] !== undefined && oldDecimal[2] !== undefined &&
    newDecimal?.[1] !== undefined && newDecimal[2] !== undefined &&
    oldDecimal[2] === newDecimal[2]
  ) {
    return `decimal(${Math.max(Number(oldDecimal[1]), Number(newDecimal[1]))},${
      oldDecimal[2]})`;
  }
  return previous;
}

interface ProjectedPartitionField {
  readonly id?: number | undefined;
  readonly name: string;
  type: string | undefined;
  fallback: string | undefined;
}

function partitionFields(table: IcebergScanTable): IcebergField[] {
  const metadata = table.metadata;
  const specs = metadata?.['partition-specs'] ?? (
    metadata?.['partition-spec']
      ? [{ 'spec-id': 0, fields: metadata['partition-spec'] }]
      : []
  );
  const projected = new Map<string, ProjectedPartitionField>();
  for (const spec of [...specs].sort((left, right) =>
    right['spec-id'] - left['spec-id'])) {
    for (const field of spec.fields) {
      const sourceId = field['source-id'] ?? field['source-ids']?.[0];
      const key = field['field-id'] === undefined
        ? `${sourceId ?? ''}:${field.name}`
        : String(field['field-id']);
      const source = sourceType(table, sourceId);
      const valueType = partitionOutputType(field.transform, source);
      let target = projected.get(key);
      if (!target) {
        target = {
          ...(field['field-id'] !== undefined && { id: field['field-id'] }),
          name: field.name,
          type: undefined,
          fallback: source,
        };
        projected.set(key, target);
      } else if (target.fallback === undefined) {
        target.fallback = source;
      }
      if (field.transform === 'void') {
        continue;
      }
      target.type = widenPartitionType(target.type, valueType);
    }
  }
  const names = new Set<string>();
  return Array.from(projected.values())
    .map(({ id, name: original, type, fallback }) => {
      let name = original;
      while (names.has(name)) {
        name += `_${id ?? names.size}`;
      }
      names.add(name);
      const resolved = type ?? fallback;
      if (!resolved) {
        return undefined;
      }
      return {
        ...(id !== undefined && { id }),
        name,
        type: resolved,
        required: false,
      } satisfies IcebergField;
    })
    .filter((field) => field !== undefined)
    .sort((left, right) => (left.id ?? 0) - (right.id ?? 0));
}

export function icebergScanMetadataFields(
  table: IcebergScanTable,
): IcebergField[] {
  const fields: IcebergField[] = [
    { id: 2147483646, name: '_file', type: 'string', required: true },
    { id: 2147483645, name: '_pos', type: 'long', required: true },
    {
      id: 2147483642,
      name: '_partition',
      type: { type: 'struct', fields: partitionFields(table) },
      required: false,
    },
    ...(table.metadata?.['format-version'] !== undefined &&
      table.metadata['format-version'] >= 3
      ? [
        {
          id: 2147483540,
          name: '_row_id',
          type: 'long',
          required: false,
        },
        {
          id: 2147483539,
          name: '_last_updated_sequence_number',
          type: 'long',
          required: false,
        },
      ]
      : []),
  ];
  return fields;
}

export function partitionStructType(
  table: IcebergScanTable,
): IcebergFieldType {
  return { type: 'struct', fields: partitionFields(table) };
}
