import { sparkDoubleString } from './values-string.ts';
import { structFieldOrder } from './struct-field-order.ts';
import type { SqlValue } from './values-core.ts';

type StructValue = Extract<SqlValue, { kind: 'struct' }>;
type ListValue = Extract<SqlValue, { kind: 'list' }>;
type MapValue = Extract<SqlValue, { kind: 'map' }>;

function isStructValue(value: SqlValue): value is StructValue {
  return typeof value === 'object' && value !== null &&
    'kind' in value && value.kind === 'struct';
}

function isListValue(value: SqlValue): value is ListValue {
  return typeof value === 'object' && value !== null &&
    'kind' in value && value.kind === 'list';
}

function isMapValue(value: SqlValue): value is MapValue {
  return typeof value === 'object' && value !== null &&
    'kind' in value && value.kind === 'map';
}

function typeProperty(type: unknown, key: string): unknown {
  return typeof type === 'object' && type !== null
    ? Reflect.get(type, key)
    : undefined;
}

export function typeName(type: unknown): string | undefined {
  if (typeof type === 'string') {
    return type;
  }
  const name = typeProperty(type, 'type');
  return typeof name === 'string' ? name : undefined;
}

function childType(type: unknown, key: string): unknown {
  if (typeName(type) === 'struct') {
    const fields = typeProperty(type, 'fields');
    if (Array.isArray(fields)) {
      const records: readonly unknown[] = fields;
      const field = records.find((item) =>
        typeProperty(item, 'name') === key,
      );
      return typeProperty(field, 'type');
    }
  }
  return typeProperty(type, key);
}

export function formatNestedSqlString(
  value: SqlValue,
  type: unknown,
  stringify: (value: Exclude<SqlValue, null>) => string,
): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'number' && typeName(type) === 'double') {
    return sparkDoubleString(value);
  }
  if (isStructValue(value)) {
    const record = value;
    return `{${structFieldOrder(record).map((name) =>
      formatNestedSqlString(
        record.fields[name] ?? null,
        childType(type, name),
        stringify,
      ),
    ).join(', ')}}`;
  }
  if (isListValue(value)) {
    const list = value;
    const element = childType(type, 'element');
    return `[${list.elements.map((item) =>
      formatNestedSqlString(item, element, stringify),
    ).join(', ')}]`;
  }
  if (isMapValue(value)) {
    const map = value;
    const key = childType(type, 'key');
    const itemType = childType(type, 'value');
    return `{${map.entries.map(([entryKey, item]) =>
      `${formatNestedSqlString(entryKey, key, stringify)} -> ` +
      formatNestedSqlString(item, itemType, stringify),
    ).join(', ')}}`;
  }
  return stringify(value);
}
