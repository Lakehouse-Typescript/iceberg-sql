import { invalidArgument, SqlError } from '../../shared/errors.ts';
import {
  nanosecondsPerMicrosecond, signed32Bits, signed64Bits,
} from '../../values/constants.ts';
import {
  convertIcebergField, icebergNestedType, writeIcebergFile,
} from '../scan/read-values.ts';
import { requireValue } from '../../shared/require-value.ts';
import type {
  IcebergField, IcebergFieldType, IcebergNestedType,
} from '../../table-source/source.ts';
import {
  castInteger,
  decimalAtScale,
  exactInteger,
  formatDecimal,
  isDate,
  isDecimal,
  isList,
  isMap,
  isStruct,
  isTimestamp,
  keyPart,
  signedInteger,
  sqlNumber,
  sqlString,
} from '../../values/values.ts';
import type { SqlValue,SqlType } from '../../values/values.ts';
import { asDecimal } from '../../values/values-core.ts';
import { sparkFloatString } from '../../values/values-string.ts';
import { identifierKey } from '../../parser/identifiers.ts';
import {
  icebergSpatialKind, icebergSpatialSrid,
} from '../../values/spatial.ts';
import { validateWkb } from '../../values/wkb.ts';

export type IcebergValue =
  | null
  | boolean
  | string
  | number
  | bigint
  | Uint8Array
  | IcebergValue[]
  | Map<IcebergValue, IcebergValue>
  | IcebergRow;
export interface IcebergRow {
  [name: string]: IcebergValue;
}

function integer(value: SqlValue, bits: number): bigint {
  return signedInteger(exactInteger(value), bits);
}

function writeInteger(
  value: SqlValue,
  type: 'int' | 'long',
): number | bigint {
  if (
    typeof value !== 'number' &&
    typeof value !== 'bigint' &&
    !isDecimal(value)
  ) {
    throw invalidArgument('Expected an Iceberg ' + type + ' numeric value');
  }
  return type === 'int'
    ? Number(castInteger(value, signed32Bits, 'Iceberg int'))
    : castInteger(value, signed64Bits, 'Iceberg long');
}

function checkMapKey(
  value: IcebergValue,
  type: IcebergFieldType,
  keys: Set<string>,
): void {
  const name = typeof type === 'string' ? type : type.type;
  if (icebergNestedType(type) || name === 'variant') {
    return;
  }
  const key = convertIcebergField('key', type, value);
  const identity = Object.is(key, -0) ? 'negative-zero' : keyPart(key);
  if (keys.has(identity)) {
    throw invalidArgument('Iceberg map keys must be unique');
  }
  keys.add(identity);
}

function writeNested(
  value: SqlValue,
  nested: IcebergNestedType | undefined,
): IcebergValue | undefined {
  if (nested?.type === 'struct' && isStruct(value)) {
    const inputFields = new Map<string, string>();
    for (const name of Object.keys(value.fields)) {
      const key = identifierKey(name);
      if (inputFields.has(key)) {
        throw invalidArgument(`Ambiguous struct field: ${name}`);
      }
      inputFields.set(key, name);
    }
    const targetFields = new Map<string, IcebergField>();
    for (const child of nested.fields) {
      const key = identifierKey(child.name);
      if (targetFields.has(key)) {
        throw invalidArgument(`Ambiguous target struct field: ${child.name}`);
      }
      targetFields.set(key, child);
    }
    for (const name of inputFields.values()) {
      if (!targetFields.has(identifierKey(name))) {
        throw invalidArgument(`Unexpected struct field: ${name}`);
      }
    }
    const output: [string, IcebergValue][] = [];
    for (const child of nested.fields) {
      const inputName = inputFields.get(identifierKey(child.name));
      if (inputName !== undefined) {
        output.push([
          child.name,
          writeValue(
            requireValue(value.fields[inputName], 'Missing struct field'),
            child,
          ),
        ]);
      }
    }
    return Object.fromEntries(output);
  }
  if (nested?.type === 'list' && isList(value)) {
    return value.elements.map((element) =>
      writeValue(element, {
        name: 'element',
        type: nested.element,
        required: nested['element-required'],
      }),
    );
  }
  if (nested?.type === 'map' && isMap(value)) {
    const keys = new Set<string>();
    return value.entries.map(([key, item]) => {
      const converted = writeValue(key, {
        name: 'key', type: nested.key, required: true,
      });
      checkMapKey(converted, nested.key, keys);
      return [
        converted,
        writeValue(item, {
          name: 'value',
          type: nested.value,
          required: nested['value-required'],
        }),
      ];
    });
  }
}

function writeExtended(
  value: Exclude<SqlValue, null>,
  type: string,
): IcebergValue | undefined {
  const spatial = icebergSpatialKind(type);
  if (spatial) {
    if (typeof value !== 'object' || value.kind !== spatial) {
      throw invalidArgument(`Expected an Iceberg ${spatial} value`);
    }
    const expected = icebergSpatialSrid(type);
    if (value.srid !== expected) {
      throw invalidArgument(
        `Spatial SRID ${value.srid} does not match column SRID ${expected}`,
      );
    }
    validateWkb(value.bytes, spatial === 'geography');
    return value.bytes;
  }
  if (type === 'uuid' && typeof value === 'string') {
    return value.toLowerCase();
  }
  if (typeof value !== 'object') {
    return;
  }
  if (type === 'time' && value.kind === 'time') {
    return value.microseconds;
  }
  if (
    (type === 'binary' || type.startsWith('fixed[')) &&
    value.kind === 'binary'
  ) {
    return value.bytes;
  }
  if (type === 'variant' && value.kind === 'variant') {
    return { metadata: value.metadata, value: value.value };
  }
  if (type === 'file' && value.kind === 'file') {
    return writeIcebergFile(value);
  }
}

function writeTimestamp(
  value: Exclude<SqlValue, null>,
  type: string,
): IcebergValue | undefined {
  if (
    !['timestamp', 'timestamptz', 'timestamp_ns', 'timestamptz_ns']
      .includes(type) ||
    !isTimestamp(value) ||
    value.withTimeZone !== type.startsWith('timestamptz')
  ) {
    return;
  }
  const divisor = type.endsWith('_ns') ? 1n : nanosecondsPerMicrosecond;
  if (value.epochNanoseconds % divisor) {
    throw new SqlError(
      'NUMERIC_OUT_OF_RANGE',
      'Timestamp exceeds target precision. Use an explicit CAST to round it.',
    );
  }
  return integer(value.epochNanoseconds / divisor, signed64Bits);
}

function writeString(
  value: Exclude<SqlValue, null>,
  sourceType?: SqlType,
  sourceFieldType?: string,
): IcebergValue | undefined {
  if (sourceType === 'double' && typeof value === 'number') {
    return sourceFieldType === 'float'
      ? sparkFloatString(value)
      : sqlString(value, 'double');
  }
  return sqlString(value);
}

function writeScalar(
  value: Exclude<SqlValue, null>,
  type: string,
  sourceType?: SqlType,
  sourceFieldType?: string,
): IcebergValue {
  if (type === 'int' || type === 'long') {
    return writeInteger(value, type);
  }
  if (type === 'float') {
    return Math.fround(sqlNumber(value));
  }
  if (type === 'double') {
    return sqlNumber(value);
  }
  if (type === 'date' && isDate(value)) {
    return value.day;
  }
  const timestamp = writeTimestamp(value, type);
  if (timestamp !== undefined) {
    return timestamp;
  }
  if (type === 'boolean' && typeof value === 'boolean') {
    return value;
  }
  if (
    type === 'string' &&
    !isList(value) &&
    !isMap(value) &&
    !isStruct(value)
  ) {
    return requireValue(
      writeString(value, sourceType, sourceFieldType),
      'Missing string value',
    );
  }
  const match = /^decimal\((\d+)\s*,\s*(\d+)\)$/.exec(type);
  if (match) {
    return formatDecimal(
      decimalAtScale(
        asDecimal(value),
        Number(match[1]),
        Number(match[2]),
        true,
      ),
    );
  }
  const extended = writeExtended(value, type);
  if (extended === undefined) {
    throw invalidArgument('Expected an Iceberg ' + type + ' value');
  }
  return extended;
}

export function writeValue(
  value: SqlValue,
  field: IcebergField,
  sourceType?: SqlType,
  sourceFieldType?: string,
): IcebergValue {
  if (value === null) {
    if (field.required) {
      throw invalidArgument('Required field cannot be NULL');
    }
    return null;
  }
  const nested = writeNested(value, icebergNestedType(field.type));
  const type =
    typeof field.type === 'string' ? field.type : field.type.type;
  return nested ?? writeScalar(value, type, sourceType, sourceFieldType);
}

