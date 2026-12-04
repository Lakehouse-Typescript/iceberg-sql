import type { IcebergFieldType } from '../table-source/source.ts';
import { isList, isMap, isStruct } from './values-core.ts';
import type { SqlStruct, SqlValue } from './values-core.ts';
import { setStructFieldOrder } from './struct-field-order.ts';
import { requireValue } from '../shared/require-value.ts';

export function orderedStruct(
  entries: readonly (readonly [string, SqlStruct['fields'][string]])[],
): SqlStruct {
  const result: SqlStruct = {
    kind: 'struct', fields: Object.fromEntries(entries),
  };
  setStructFieldOrder(result, entries.map(([name]) => name));
  return result;
}

type BindOrder = (value: SqlValue) => SqlValue;

export function bindStructOrder(
  type?: IcebergFieldType,
): BindOrder | undefined {
  if (!type || typeof type === 'string') {
    return;
  }
  if (type.type === 'struct' && 'fields' in type) {
    const fields = type.fields.map(({ name, type: field }) => ({
      name, bind: bindStructOrder(field),
    }));
    const order = fields.map(({ name }) => name);
    const nested = fields.filter(({ bind }) => bind !== undefined);
    return (value) => {
      if (!isStruct(value)) {
        return value;
      }
      let fields = value.fields;
      if (nested.length) {
        const mapped = { ...fields };
        for (const { name, bind } of nested) {
          if (Object.hasOwn(fields, name)) {
            mapped[name] = requireValue(
              bind,
              'Missing nested struct binder',
            )(fields[name] ?? null);
          }
        }
        fields = mapped;
      }
      const result: SqlStruct = { kind: 'struct', fields };
      setStructFieldOrder(result, order);
      return result;
    };
  }
  if (type.type === 'list' && 'element' in type) {
    const bind = bindStructOrder(type.element);
    if (bind) {
      return (value) => isList(value)
        ? { kind: 'list', elements: value.elements.map(bind) }
        : value;
    }
  }
  if (type.type === 'map' && 'value' in type) {
    const key = bindStructOrder(type.key);
    const item = bindStructOrder(type.value);
    if (key || item) {
      return (value) => isMap(value)
        ? {
          kind: 'map',
          entries: value.entries.map(([k, v]) => [
            key ? key(k) : k, item ? item(v) : v,
          ]),
        }
        : value;
    }
  }
}
