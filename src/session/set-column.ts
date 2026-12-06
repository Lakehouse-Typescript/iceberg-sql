import { invalidArgument } from '../shared/errors.ts';
import { signed32Bits } from '../values/constants.ts';
import {
  icebergColumn, icebergNestedType,
} from '../iceberg/scan/read-values.ts';
import type {
  EngineColumn, IcebergFieldType, IcebergNestedType,
} from '../table-source/source.ts';
import { identifierKey, sameIdentifier } from '../parser/identifiers.ts';
import {
  decimalType,
  decimalTypeName,
  integralDecimalType,
  mergeDecimalTypes,
  promoteDecimalValue,
} from '../values/decimal-type.ts';
import {
  comparisonCoercion,
  decimalAtScale,
  exactInteger,
  hashKey,
  isList,
  isMap,
  isStruct,
  mergeTypes,
  promoteValue,
  signedInteger,
} from '../values/values.ts';
import type { HashKey, SqlType, SqlValue } from '../values/values.ts';
import { orderedStruct } from '../values/struct-order.ts';
import { asDecimal } from '../values/values-core.ts';
import { isTimestampType } from '../values/temporal-types.ts';

function commonStorage(a: EngineColumn, b: EngineColumn, type: SqlType) {
  if (type === 'decimal') {
    const left = decimalType(a.icebergType) ?? integralDecimalType(a.type);
    const right = decimalType(b.icebergType) ?? integralDecimalType(b.type);
    if (left && right) {
      return decimalTypeName(mergeDecimalTypes(left, right));
    }
    if (left && b.type === 'unknown') {
      return decimalTypeName(left);
    }
    if (right && a.type === 'unknown') {
      return decimalTypeName(right);
    }
  }
  if (
    isTimestampType(type) &&
    (a.icebergType?.endsWith('_ns') || b.icebergType?.endsWith('_ns'))
  ) {
    return type + '_ns';
  }
  if (type === 'double' && [a, b].every(
    (column) => column.type === 'unknown' || column.icebergType === 'float',
  )) {
    return 'float';
  }
}

function setType(left: SqlType, right: SqlType): SqlType {
  return comparisonCoercion([left, right]) ?? mergeTypes(left, right);
}

function commonField(
  a: IcebergFieldType,
  b: IcebergFieldType,
): IcebergFieldType {
  const left = icebergNestedType(a);
  const right = icebergNestedType(b);
  if (left || right) {
    if (!left || !right) {
      throw invalidArgument('Set operation has incompatible nested types');
    }
    return commonNested(left, right);
  }
  const aColumn = icebergColumn({ name: '', type: a });
  const bColumn = icebergColumn({ name: '', type: b });
  const type = setType(aColumn.type, bColumn.type);
  const storage = commonStorage(aColumn, bColumn, type);
  if (storage) {
    return storage;
  }
  if (aColumn.icebergType === bColumn.icebergType) {
    return a;
  }
  if (type === 'bigint') {
    return 'long';
  }
  return type;
}

function commonNested(
  left: IcebergNestedType,
  right: IcebergNestedType,
): IcebergNestedType {
  if (left.type === 'list' && right.type === 'list') {
    return {
      type: 'list',
      element: commonField(left.element, right.element),
      'element-required': left['element-required'] === true &&
        right['element-required'] === true,
    };
  }
  if (left.type === 'map' && right.type === 'map') {
    return {
      type: 'map',
      key: commonField(left.key, right.key),
      value: commonField(left.value, right.value),
      'value-required': left['value-required'] === true &&
        right['value-required'] === true,
    };
  }
  if (left.type === 'struct' && right.type === 'struct' &&
    left.fields.length === right.fields.length) {
    const fields = left.fields.map((field, index) => {
      const other = right.fields[index];
      if (!other || !sameIdentifier(field.name, other.name)) {
        throw invalidArgument('Set operation struct fields must match');
      }
      return {
        name: field.name,
        type: commonField(field.type, other.type),
        required: field.required === true && other.required === true,
      };
    });
    return { type: 'struct', fields };
  }
  throw invalidArgument('Set operation has incompatible nested field types');
}

export function setColumn(a: EngineColumn, b: EngineColumn): EngineColumn {
  const type = setType(a.type, b.type);
  const left = a.icebergFieldType;
  const right = b.icebergFieldType;
  let nested: IcebergNestedType | undefined;
  if (left && right) {
    nested = commonNested(left, right);
  } else if (a.type === 'unknown' || b.type === 'unknown') {
    nested = left ?? right;
  }
  if (nested) {
    return {
      name: a.name, type, icebergFieldType: nested, icebergType: nested.type,
    };
  }
  const storage = commonStorage(a, b, type);
  return { name: a.name, type, ...(storage && { icebergType: storage }) };
}

type Promote = (value: SqlValue) => SqlValue;

function promoteField(field: IcebergFieldType): Promote {
  const nested = icebergNestedType(field);
  if (nested) {
    return promoteNested(nested);
  }
  const { type, icebergType } = icebergColumn({ name: '', type: field });
  const fixed = decimalType(icebergType);
  if (fixed) {
    return (value) => value === null ? null
      : decimalAtScale(asDecimal(value), fixed.precision, fixed.scale);
  }
  if (type === 'integer') {
    return (value) => value === null ? null
      : Number(signedInteger(exactInteger(value), signed32Bits));
  }
  return (value) => promoteValue(value, type);
}

function promoteNested(nested: IcebergNestedType): Promote {
  switch (nested.type) {
    case 'list': {
      const element = promoteField(nested.element);
      return (value) => {
        if (value === null) {
          return null;
        }
        if (!isList(value)) {
          throw invalidArgument('Set operation expected an array value');
        }
        return { kind: 'list', elements: value.elements.map(element) };
      };
    }
    case 'map': {
      const key = promoteField(nested.key);
      const item = promoteField(nested.value);
      return (value) => {
        if (value === null) {
          return null;
        }
        if (!isMap(value)) {
          throw invalidArgument('Set operation expected a map value');
        }
        const keys = new Set<HashKey>();
        const entries = value.entries.map(
          ([sourceKey, sourceValue]): readonly [SqlValue, SqlValue] => {
            const converted = key(sourceKey);
            if (converted === null) {
              throw invalidArgument('Set operation map keys must be non-null');
            }
            const identity = Object.is(converted, -0) ? 'negative-zero'
              : hashKey(converted);
            if (keys.has(identity)) {
              throw invalidArgument('Map keys collide after set promotion');
            }
            keys.add(identity);
            return [converted, item(sourceValue)];
          },
        );
        return { kind: 'map', entries };
      };
    }
    case 'struct': {
      const fields = nested.fields.map(({ name, type }) => ({
        name, key: identifierKey(name), promote: promoteField(type),
      }));
      const names = new Set(fields.map(({ key }) => key));
      return (value) => {
        if (value === null) {
          return null;
        }
        if (!isStruct(value)) {
          throw invalidArgument('Set operation expected a struct value');
        }
        const record = new Map<string, SqlValue>();
        for (const [name, item] of Object.entries(value.fields)) {
          const key = identifierKey(name);
          if (!names.has(key) || record.has(key)) {
            throw invalidArgument(`Unexpected set operation field: ${name}`);
          }
          record.set(key, item);
        }
        const entries = fields.map(
          ({ name, key, promote }): [string, SqlValue] =>
            [name, promote(record.get(key) ?? null)],
        );
        return orderedStruct(entries);
      };
    }
  }
}

export function setPromoter(
  { type, icebergType, icebergFieldType }: EngineColumn,
): Promote {
  if (icebergFieldType) {
    return promoteNested(icebergFieldType);
  }
  const fixed = decimalType(icebergType);
  return fixed
    ? (value) => promoteDecimalValue(value, fixed)
    : (value) => promoteValue(value, type);
}
