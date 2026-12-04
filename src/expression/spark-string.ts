import { invalidArgument } from '../shared/errors.ts';
import {
  checkStringLength,
  defaultMaxStringLength,
} from '../runtime/limits.ts';
import { signed32Bits } from '../values/constants.ts';
import { requireValue } from '../shared/require-value.ts';
import { arity, requireType, strict } from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';
import { castInteger, isList, sqlString, valueType } from '../values/values.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import { sparkDoubleString, sparkFloatString } from './expression-cast.ts';

const textTypes = new Set<SqlType>([
  'string', 'integer', 'bigint', 'decimal', 'double', 'boolean',
  'date', 'timestamp', 'timestamptz', 'unknown',
]);
const textOrList = new Set<SqlType>([...textTypes, 'list']);
const integerTypes = new Set<SqlType>([
  'integer', 'bigint', 'string', 'unknown',
]);
const textMatches = {
  startswith: String.prototype.startsWith,
  endswith: String.prototype.endsWith,
  contains: String.prototype.includes,
};

type ScalarValue = Exclude<SqlValue, null>;

function text(
  value: ScalarValue | undefined,
  declared?: SqlType,
  float = false,
): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value === undefined) {
    throw invalidArgument('Expected a string argument');
  }
  const type = declared ?? valueType(value);
  if (!textTypes.has(type)) {
    throw invalidArgument('Expected a string argument');
  }
  if (typeof value === 'number' && type === 'double') {
    return float ? sparkFloatString(value) : sparkDoubleString(value);
  }
  return sqlString(value);
}

function integer(value: ScalarValue | undefined): number {
  const argument = requireValue(value, 'Missing integer argument');
  return Number(castInteger(argument, signed32Bits));
}

function concatWithSeparator(
  args: readonly SqlType[],
  maximum: number,
  floatArguments?: readonly boolean[],
  argumentFields?: readonly (IcebergFieldType | undefined)[],
): ScalarCall {
  const [separator, ...inputs] = args;
  if (!separator) {
    throw invalidArgument('CONCAT_WS expects a separator');
  }
  requireType('concat_ws', [separator], textTypes, 'string separator');
  requireType('concat_ws', inputs, textOrList, 'strings or lists');
  return {
    type: 'string',
    evaluate([separatorValue, ...values]) {
      if (separatorValue === null) {
        return null;
      }
      const separatorText = text(
        separatorValue,
        separator,
        floatArguments?.[0],
      );
      const parts: string[] = [];
      let length = 0;
      for (const [index, item] of values.entries()) {
        const type = requireValue(
          inputs[index],
          'Missing CONCAT_WS input type',
        );
        const list = isList(item);
        const fieldType = icebergNestedType(argumentFields?.[index + 1]);
        const element = fieldType?.type === 'list'
          ? fieldType.element
          : undefined;
        const elementType = element === 'double' || element === 'float'
          ? 'double'
          : undefined;
        for (const value of list ? item.elements : [item]) {
          if (value !== null) {
            const part = text(
              value,
              list ? elementType : type,
              element === 'float' || floatArguments?.[index + 1],
            );
            if (parts.length) {
              length += separatorText.length;
              checkStringLength(length, maximum, 'concat_ws');
            }
            length += part.length;
            checkStringLength(length, maximum, 'concat_ws');
            parts.push(part);
          }
        }
      }
      return parts.join(separatorText);
    },
  };
}

function position(input: string, needle: string): number {
  const offset = input.indexOf(needle);
  if (offset < 0) {
    return 0;
  }
  let index = 1;
  for (const _ of input.slice(0, offset)) {
    index++;
  }
  return index;
}

function codePointSize(input: string, maximum: number) {
  let count = 0;
  for (const _ of input) {
    if (count === maximum) {
      return { count, exhausted: false };
    }
    count++;
  }
  return { count, exhausted: true };
}

function prefixLength(input: string, count: number): number {
  let length = 0;
  let points = 0;
  for (const point of input) {
    if (points === count) {
      break;
    }
    length += point.length;
    points++;
  }
  return length;
}

function takeCodePoints(
  input: string,
  count: number,
  maximum: number,
  operator: string,
) {
  const points: string[] = [];
  let length = 0;
  for (const point of input) {
    if (points.length === count) {
      return { points, length, exhausted: false };
    }
    points.push(point);
    length += point.length;
    checkStringLength(length, maximum, operator);
  }
  return { points, length, exhausted: true };
}

function pad(
  input: string,
  length: number,
  fill: string,
  left: boolean,
  maximum: number,
  operator: string,
) {
  const target = Math.max(0, length);
  const sourceSize = codePointSize(input, target);
  if (!sourceSize.exhausted || sourceSize.count === target) {
    checkStringLength(prefixLength(input, target), maximum, operator);
    return takeCodePoints(input, target, maximum, operator).points.join('');
  }
  if (!fill) {
    checkStringLength(input.length, maximum, operator);
    return input;
  }
  const needed = target - sourceSize.count;
  const paddingSize = codePointSize(fill, needed);
  let padText: string;
  if (!paddingSize.exhausted || paddingSize.count === needed) {
    const paddingLength = prefixLength(fill, needed);
    checkStringLength(
      input.length + paddingLength, maximum, operator,
    );
    padText = takeCodePoints(fill, needed, maximum, operator).points.join('');
  } else {
    const repeat = Math.floor(needed / paddingSize.count);
    const remainder = needed % paddingSize.count;
    const tailLength = prefixLength(fill, remainder);
    const padLength = repeat * fill.length + tailLength;
    checkStringLength(input.length + padLength, maximum, operator);
    const tail = takeCodePoints(fill, remainder, maximum, operator).points
      .join('');
    padText = fill.repeat(repeat) + tail;
  }
  checkStringLength(input.length + padText.length, maximum, operator);
  return left ? padText + input : input + padText;
}

function splitPart(input: string, delimiter: string, index: number): string {
  if (index === 0) {
    throw invalidArgument('SPLIT_PART index must be nonzero');
  }
  const parts = delimiter ? input.split(delimiter) : [input];
  return parts.at(index > 0 ? index - 1 : index) ?? '';
}

function translate(
  input: string,
  matching: string,
  replacement: string,
  maximum: number,
) {
  const replacements = Array.from(replacement);
  const characters = new Map<string, string>();
  for (const [index, character] of Array.from(matching).entries()) {
    if (!characters.has(character)) {
      characters.set(character, replacements[index] ?? '');
    }
  }
  const output: string[] = [];
  let length = 0;
  for (const value of input) {
    const translated = characters.get(value) ?? value;
    length += translated.length;
    checkStringLength(length, maximum, 'translate');
    output.push(translated);
  }
  return output.join('');
}

function locate(input: string, needle: string, start = 1): number {
  if (start < 1) {
    return 0;
  }
  if (needle === '') {
    return 1;
  }
  let from = 0;
  let position = 1;
  for (const character of input) {
    if (position === start) {
      break;
    }
    from += character.length;
    position++;
  }
  const offset = input.indexOf(needle, from);
  if (offset < 0) {
    return 0;
  }
  for (const _ of input.slice(from, offset)) {
    position++;
  }
  return position;
}

function takeSide(input: string, count: number, left: boolean): string {
  if (count <= 0) {
    return '';
  }
  const points = Array.from(input);
  return left ? points.slice(0, count).join('') : points.slice(-count).join('');
}

function stringSearchCall(
  name: string,
  args: readonly SqlType[],
  floatArguments?: readonly boolean[],
): ScalarCall | undefined {
  switch (name) {
    case 'startswith':
    case 'endswith':
    case 'contains':
    case 'instr': {
      arity(name, args, 2);
      requireType(name, args, textTypes, 'string');
      if (name === 'instr') {
        return strict('integer', ([input, needle]) =>
          position(
            text(input, args[0], floatArguments?.[0]),
            text(needle, args[1], floatArguments?.[1]),
          ),
        );
      }
      const method = textMatches[name];
      return strict('boolean', ([input, needle]) =>
        method.call(
          text(input, args[0], floatArguments?.[0]),
          text(needle, args[1], floatArguments?.[1]),
        ),
      );
    }
    case 'locate':
    case 'position':
      arity(name, args, 2, name === 'locate' ? 3 : 2);
      requireType(name, args.slice(0, 2), textTypes, 'string');
      requireType(name, args.slice(2), integerTypes, 'integer start position');
      return strict('integer', ([needle, input, start = 1]) =>
        locate(
          text(input, args[1], floatArguments?.[1]),
          text(needle, args[0], floatArguments?.[0]),
          integer(start),
        ),
      );
    default:
      return undefined;
  }
}

function stringCharacterCall(
  name: string,
  args: readonly SqlType[],
  maximum: number,
  floatArguments?: readonly boolean[],
): ScalarCall | undefined {
  switch (name) {
    case 'left':
    case 'right':
      arity(name, args, 2);
      requireType(name, args.slice(0, 1), textTypes, 'string');
      requireType(name, args.slice(1), integerTypes, 'integer length');
      return strict('string', ([input, count]) => {
        const result = takeSide(
          text(input, args[0], floatArguments?.[0]),
          integer(count),
          name === 'left',
        );
        checkStringLength(result.length, maximum, name);
        return result;
      });
    case 'initcap':
      arity(name, args, 1);
      requireType(name, args, textTypes, 'string');
      return strict('string', ([value]) => {
        const input = text(value, args[0], floatArguments?.[0]).toLowerCase();
        const result = input.replace(
          /(^|\s)(\p{L})/gu,
          (_match, space: string, letter: string) =>
            space + letter.toUpperCase(),
        );
        checkStringLength(result.length, maximum, name);
        return result;
      });
    case 'ascii':
      arity(name, args, 1);
      requireType(name, args, textTypes, 'string');
      return strict('integer', ([value]) => {
        const input = text(value, args[0], floatArguments?.[0]);
        return input.codePointAt(0) ?? 0;
      });
    case 'chr':
      arity(name, args, 1);
      requireType(name, args, integerTypes, 'integer');
      return strict('string', ([value]) => {
        const point = integer(value);
        if (point < 0) {
          return '';
        }
        return String.fromCharCode(point & 0xff);
      });
    case 'octet_length':
      arity(name, args, 1);
      requireType(name, args, textTypes, 'string');
      return strict('integer', ([value]) =>
        new TextEncoder().encode(
          text(value, args[0], floatArguments?.[0]),
        ).length,
      );
    default:
      return undefined;
  }
}

function stringTransformCall(
  name: string,
  args: readonly SqlType[],
  maximum: number,
  floatArguments?: readonly boolean[],
): ScalarCall | undefined {
  switch (name) {
    case 'lpad':
    case 'rpad':
      arity(name, args, 2, 3);
      requireType(name, args.slice(0, 1), textTypes, 'string');
      requireType(name, args.slice(1, 2), integerTypes, 'integer length');
      requireType(name, args.slice(2), textTypes, 'string padding');
      return strict('string', ([input, length, fill = ' ']) =>
        pad(
          text(input, args[0], floatArguments?.[0]),
          integer(length),
          text(fill, args[2], floatArguments?.[2]),
          name === 'lpad',
          maximum,
          name,
        ),
      );
    case 'split_part':
      arity(name, args, 3);
      requireType(name, args.slice(0, 2), textTypes, 'string');
      requireType(name, args.slice(2), integerTypes, 'integer index');
      return strict('string', ([input, delimiter, index]) =>
        splitPart(
          text(input, args[0], floatArguments?.[0]),
          text(delimiter, args[1], floatArguments?.[1]),
          integer(index),
        ),
      );
    case 'translate':
      arity(name, args, 3);
      requireType(name, args, textTypes, 'string');
      return strict('string', ([input, matching, replacement]) =>
        translate(
          text(input, args[0], floatArguments?.[0]),
          text(matching, args[1], floatArguments?.[1]),
          text(replacement, args[2], floatArguments?.[2]),
          maximum,
        ),
      );
    case 'repeat':
      arity(name, args, 2);
      requireType(name, args.slice(0, 1), textTypes, 'string');
      requireType(name, args.slice(1), integerTypes, 'integer count');
      return strict('string', ([input, count]) => {
        const value = text(input, args[0], floatArguments?.[0]);
        const repeat = Math.max(0, integer(count));
        checkStringLength(value.length * repeat, maximum, name);
        return value.repeat(repeat);
      });
    case 'substr':
      arity(name, args, 2, 3);
      requireType(name, args.slice(0, 1), textTypes, 'string');
      requireType(name, args.slice(1, 3), integerTypes, 'integer');
      return strict('string', ([input, start, count]) => {
        const characters = Array.from(
          text(input, args[0], floatArguments?.[0]),
        );
        const position = integer(start);
        const offset = position < 0
          ? characters.length + position
          : Math.max(0, position - 1);
        const first = Math.max(0, offset);
        const end = count === undefined ? undefined
          : Math.max(first, offset + integer(count));
        return characters.slice(first, end).join('');
      });
    default:
      return undefined;
  }
}

export function stringCall(
  name: string,
  args: readonly SqlType[],
  maximum = defaultMaxStringLength,
  floatArguments?: readonly boolean[],
  argumentFields?: readonly (IcebergFieldType | undefined)[],
): ScalarCall | undefined {
  if (name === 'concat_ws') {
    return concatWithSeparator(args, maximum, floatArguments, argumentFields);
  }
  return stringSearchCall(name, args, floatArguments) ??
    stringCharacterCall(name, args, maximum, floatArguments) ??
    stringTransformCall(name, args, maximum, floatArguments) ??
    finalStringCall(name, args, floatArguments);
}

function finalStringCall(
  name: string,
  args: readonly SqlType[],
  floatArguments?: readonly boolean[],
): ScalarCall | undefined {
  switch (name) {
    case 'reverse':
      arity(name, args, 1);
      requireType(name, args, textOrList, 'string or list');
      if (args[0] === 'list') {
        return strict('list', ([input]) => {
          if (input === undefined || !isList(input)) {
            throw invalidArgument('REVERSE expects a list');
          }
          return { kind: 'list', elements: [...input.elements].reverse() };
        });
      }
      return strict('string', ([input]) =>
        Array.from(text(input, args[0], floatArguments?.[0]))
          .reverse().join(''),
      );
    default:
      return undefined;
  }
}
import type { IcebergFieldType } from '../table-source/source.ts';
import { icebergNestedType } from '../iceberg/scan/read-values.ts';
