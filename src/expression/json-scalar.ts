import { invalidArgument } from '../shared/errors.ts';
import type { IcebergFieldType } from '../table-source/source.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import {
  formatDecimal,
  isDate,
  isDecimal,
  isList,
  isMap,
  isStruct,
  isTimestamp,
  sqlString,
  valueType,
} from '../values/values.ts';
import { cast } from './expression-cast.ts';
import { arity, requireType, strict } from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';
import {
  fromJsonValue,
  getJsonObject,
  parseJsonSchema,
  parseJsonType,
  toJson,
} from './json-support.ts';
import {
  decodeVariantValue,
  encodeJsonVariant,
  parseJsonDocument,
  parseJsonPath,
  variantAtPath,
} from '../values/variant.ts';

const string = new Set<SqlType>(['string', 'unknown']);
const variant = new Set<SqlType>(['variant', 'unknown']);
const jsonSerializable = new Set<SqlType>([
  'struct', 'list', 'map', 'variant', 'unknown',
]);

function targetFromLiteral(
  literalArgs: readonly (string | undefined)[] | undefined,
) {
  const target = literalArgs?.[2];
  return target === undefined ? undefined : parseJsonType(target);
}

function decodedJsonValue(value: SqlValue): unknown {
  if (
    value === null || typeof value === 'string' || typeof value === 'boolean' ||
    typeof value === 'number' || typeof value === 'bigint'
  ) {
    return value;
  }
  if (isStruct(value)) {
    return Object.fromEntries(
      Object.entries(value.fields).map(([name, entry]) => [
        name,
        decodedJsonValue(entry ?? null),
      ]),
    );
  }
  if (isList(value)) {return value.elements.map(decodedJsonValue);}
  if (isMap(value)) {
    return Object.fromEntries(value.entries.map(([key, entry]) => [
      key === null ? 'null' : sqlString(key),
      decodedJsonValue(entry),
    ]));
  }
  if (isDecimal(value)) {return formatDecimal(value);}
  if (isDate(value) || isTimestamp(value) || value.kind === 'time') {
    return sqlString(value);
  }
  if (value.kind === 'binary') {return value.bytes;}
  return sqlString(value);
}

export function jsonScalarCall(
  name: string,
  args: readonly SqlType[],
  literalArgs?: readonly (string | undefined)[],
): ScalarCall | undefined {
  switch (name) {
    case 'parse_json':
      arity(name, args, 1);
      requireType(name, args, string, 'string');
      return strict('variant', ([value]) => {
        if (typeof value !== 'string') {
          throw invalidArgument('PARSE_JSON expects a string');
        }
        return encodeJsonVariant(value);
      });
    case 'variant_get':
    case 'try_variant_get': {
      arity(name, args, 2, 3);
      requireType(name, args.slice(0, 1), variant, 'VARIANT');
      requireType(name, args.slice(1, 2), string, 'string path');
      if (args.length === 3) {
        requireType(name, args.slice(2), string, 'string target type');
        if (literalArgs?.[2] === undefined) {
          throw invalidArgument(
            `${name.toUpperCase()} target type must be a string literal`,
          );
        }
      }
      const target = targetFromLiteral(literalArgs);
      return strict(
        target?.sqlType ?? 'variant',
        ([input, path, targetName]) => {
          if (
            input === null || typeof input !== 'object' ||
            input.kind !== 'variant' || typeof path !== 'string'
          ) {
            return null;
          }
          const subvariant = variantAtPath(input, parseJsonPath(path));
          if (!subvariant) {return null;}
          const targetType = target ?? (
            typeof targetName === 'string'
              ? parseJsonType(targetName)
              : undefined
          );
          if (!targetType || targetType.sqlType === 'variant') {
            return subvariant;
          }
          const decoded = decodeVariantValue(subvariant);
          try {
            if (['struct', 'list', 'map'].includes(targetType.sqlType)) {
              return fromJsonValue(decodedJsonValue(decoded), targetType);
            }
            return cast(targetType.dataType, decoded, valueType(decoded));
          } catch (error) {
            if (name === 'try_variant_get') {return null;}
            throw error;
          }
        },
      );
    }
    case 'get_json_object':
      arity(name, args, 2);
      requireType(name, args, string, 'string');
      return strict('string', ([json, path]) => {
        if (typeof json !== 'string' || typeof path !== 'string') {return null;}
        try {
          return getJsonObject(json, parseJsonPath(path));
        } catch {
          return null;
        }
      });
    case 'from_json': {
      arity(name, args, 2);
      requireType(name, args, string, 'string');
      const schemaLiteral = literalArgs?.[1];
      if (schemaLiteral === undefined) {
        throw invalidArgument('FROM_JSON schema must be a string literal');
      }
      const schema = schemaLiteral === undefined
        ? undefined
        : parseJsonSchema(schemaLiteral);
      return strict(schema?.sqlType ?? 'struct', ([json, schemaText]) => {
        if (typeof json !== 'string' || typeof schemaText !== 'string') {
          return null;
        }
        const parsedSchema = schema ?? parseJsonSchema(schemaText);
        let value: unknown;
        try {
          value = parseJsonDocument(json);
        } catch {
          return null;
        }
        return fromJsonValue(value, parsedSchema);
      });
    }
    case 'to_json':
      arity(name, args, 1);
      requireType(
        name,
        args,
        jsonSerializable,
        'struct, array, map, or VARIANT',
      );
      return strict('string', ([value]) => {
        if (value === undefined) {return null;}
        try {
          return toJson(value);
        } catch (error) {
          if (error instanceof Error) {throw error;}
          throw invalidArgument('TO_JSON could not serialize its value');
        }
      });
    default:
      return undefined;
  }
}

export function jsonFunctionFieldType(
  name: string,
  literalArgs: readonly (string | undefined)[],
): IcebergFieldType | undefined {
  if (name === 'from_json' && literalArgs[1] !== undefined) {
    return parseJsonSchema(literalArgs[1]).fieldType;
  }
  if (
    (name === 'variant_get' || name === 'try_variant_get') &&
    literalArgs[2] !== undefined
  ) {
    return parseJsonType(literalArgs[2]).fieldType;
  }
}

export function jsonFunctionType(
  name: string,
  args: readonly SqlType[],
  literalArgs?: readonly (string | undefined)[],
): SqlType | undefined {
  return jsonScalarCall(name, args, literalArgs)?.type;
}
