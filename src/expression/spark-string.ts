import { invalidArgument } from '../shared/errors.ts';
import { signed32Bits } from '../values/constants.ts';
import { requireValue } from '../shared/require-value.ts';
import { arity, requireType, strict } from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';
import { castInteger, isList, sqlString, valueType } from '../values/values.ts';
import type { SqlType, SqlValue } from '../values/values.ts';

const textTypes = new Set<SqlType>([
  'string', 'integer', 'bigint', 'decimal', 'double', 'boolean',
  'date', 'timestamp', 'timestamptz', 'unknown',
]);
const textOrList = new Set<SqlType>([...textTypes, 'list']);
const integerTypes = new Set<SqlType>(['integer', 'string', 'unknown']);
const textMatches = {
  startswith: String.prototype.startsWith,
  endswith: String.prototype.endsWith,
  contains: String.prototype.includes,
};

type ScalarValue = Exclude<SqlValue, null>;

function text(value: ScalarValue | undefined): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value === undefined || !textTypes.has(valueType(value))) {
    throw invalidArgument('Expected a string argument');
  }
  return sqlString(value);
}

function integer(value: ScalarValue | undefined): number {
  const argument = requireValue(value, 'Missing integer argument');
  return Number(castInteger(argument, signed32Bits));
}

function concatWithSeparator(args: readonly SqlType[]): ScalarCall {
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
      const parts: string[] = [];
      for (const item of values) {
        for (const value of isList(item) ? item.elements : [item]) {
          if (value !== null) {
            parts.push(text(value));
          }
        }
      }
      return parts.join(text(separatorValue));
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

function pad(input: string, length: number, fill: string, left: boolean) {
  const target = Math.max(0, length);
  const points = Array.from(input);
  if (target <= points.length) {
    return points.slice(0, target).join('');
  }
  if (!fill) {
    return input;
  }
  const padding = Array.from(fill);
  const needed = target - points.length;
  const full = fill.repeat(Math.floor(needed / padding.length));
  const tail = padding.slice(0, needed % padding.length).join('');
  return left ? full + tail + input : input + full + tail;
}

function splitPart(input: string, delimiter: string, index: number): string {
  if (index === 0) {
    throw invalidArgument('SPLIT_PART index must be nonzero');
  }
  const parts = delimiter ? input.split(delimiter) : [input];
  return parts.at(index > 0 ? index - 1 : index) ?? '';
}

function translate(input: string, matching: string, replacement: string) {
  const replacements = Array.from(replacement);
  const characters = new Map<string, string>();
  for (const [index, character] of Array.from(matching).entries()) {
    if (!characters.has(character)) {
      characters.set(character, replacements[index] ?? '');
    }
  }
  return Array.from(input, (value) => characters.get(value) ?? value).join('');
}

export function stringCall(
  name: string,
  args: readonly SqlType[],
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
          position(text(input), text(needle)),
        );
      }
      const method = textMatches[name];
      return strict('boolean', ([input, needle]) =>
        method.call(text(input), text(needle)),
      );
    }
    case 'concat_ws':
      return concatWithSeparator(args);
    case 'lpad':
    case 'rpad':
      arity(name, args, 2, 3);
      requireType(name, args.slice(0, 1), textTypes, 'string');
      requireType(name, args.slice(1, 2), integerTypes, 'integer length');
      requireType(name, args.slice(2), textTypes, 'string padding');
      return strict('string', ([input, length, fill = ' ']) =>
        pad(text(input), integer(length), text(fill), name === 'lpad'),
      );
    case 'split_part':
      arity(name, args, 3);
      requireType(name, args.slice(0, 2), textTypes, 'string');
      requireType(name, args.slice(2), integerTypes, 'integer index');
      return strict('string', ([input, delimiter, index]) =>
        splitPart(text(input), text(delimiter), integer(index)),
      );
    case 'translate':
      arity(name, args, 3);
      requireType(name, args, textTypes, 'string');
      return strict('string', ([input, matching, replacement]) =>
        translate(text(input), text(matching), text(replacement)),
      );
    case 'repeat':
      arity(name, args, 2);
      requireType(name, args.slice(0, 1), textTypes, 'string');
      requireType(name, args.slice(1), integerTypes, 'integer count');
      return strict('string', ([input, count]) =>
        text(input).repeat(Math.max(0, integer(count))),
      );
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
        Array.from(text(input)).reverse().join(''),
      );
  }
}
