import { invalidArgument } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import type { IcebergFieldType } from '../table-source/source.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import {
  formatDecimal,
  isDate,
  isDecimal,
  isList,
  isStruct,
  isTimestamp,
  sqlString,
  valueType,
} from '../values/values.ts';
import { cast } from './expression-cast.ts';
import {
  arity,
  requireType,
  strict,
  stringArgumentTypes,
} from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';
import { parseJsonObjectPath } from '../values/variant-path.ts';
import { isJsonPrimitive } from './json-document.ts';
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
import { schemaOfVariant } from '../values/variant-schema.ts';

const variant = new Set<SqlType>(['variant', 'unknown']);

function schemaOfVariantCall(
  name: string, args: readonly SqlType[],
): ScalarCall {
  arity(name, args, 1);
  requireType(name, args, variant, 'VARIANT');
  return strict('string', ([value]) => {
    if (
      value === undefined || typeof value !== 'object' ||
      value.kind !== 'variant'
    ) {
      throw invalidArgument('SCHEMA_OF_VARIANT expects a VARIANT');
    }
    return schemaOfVariant(value);
  });
}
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
  if (isJsonPrimitive(value)) {
    return value;
  }
  if (isStruct(value)) {
    return Object.fromEntries(
      Object.entries(value.fields).map(([name, entry]) => [
        name,
        decodedJsonValue(entry),
      ]),
    );
  }
  if (isList(value)) {return value.elements.map(decodedJsonValue);}
  if (isDecimal(value)) {return formatDecimal(value);}
  if (isDate(value) || isTimestamp(value) || value.kind === 'time') {
    return sqlString(value);
  }
  if (value.kind === 'binary') {return value.bytes;}
}

export function jsonScalarCall(
  name: string,
  args: readonly SqlType[],
  literalArgs?: readonly (string | undefined)[],
): ScalarCall | undefined {
  switch (name) {
    case 'schema_of_variant':
      return schemaOfVariantCall(name, args);
    case 'parse_json':
      arity(name, args, 1);
      requireType(name, args, stringArgumentTypes, 'string');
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
      requireType(name, args.slice(1, 2), stringArgumentTypes, 'string path');
      if (args.length === 3) {
        requireType(
          name, args.slice(2), stringArgumentTypes, 'string target type',
        );
        if (literalArgs?.[2] === undefined) {
          throw invalidArgument(
            `${name.toUpperCase()} target type must be a string literal`,
          );
        }
      }
      const target = targetFromLiteral(literalArgs);
      return strict(
        target?.sqlType ?? 'variant',
        ([input, path]) => {
          if (
            input === null || typeof input !== 'object' ||
            input.kind !== 'variant' || typeof path !== 'string'
          ) {
            return null;
          }
          const subvariant = variantAtPath(input, parseJsonPath(path));
          if (!subvariant) {return null;}
          const targetType = target;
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
      requireType(name, args, stringArgumentTypes, 'string');
      return strict('string', ([json, path]) => {
        if (typeof json !== 'string' || typeof path !== 'string') {return null;}
        try {
          return getJsonObject(json, parseJsonObjectPath(path));
        } catch {
          return null;
        }
      });
    case 'from_json': {
      arity(name, args, 2);
      requireType(name, args, stringArgumentTypes, 'string');
      const schemaLiteral = literalArgs?.[1];
      if (schemaLiteral === undefined) {
        throw invalidArgument('FROM_JSON schema must be a string literal');
      }
      const schema = parseJsonSchema(schemaLiteral);
      return strict(schema.sqlType, ([json, schemaText]) => {
        if (typeof json !== 'string' || typeof schemaText !== 'string') {
          return null;
        }
        let value: unknown;
        try {
          value = parseJsonDocument(json);
        } catch {
          return null;
        }
        return fromJsonValue(value, schema);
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
        try {
          return toJson(requireValue(value, 'Missing TO_JSON value'));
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
