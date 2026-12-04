import { invalidArgument } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import {
  checkStringLength,
  defaultMaxStringLength,
} from '../runtime/limits.ts';
import { signed32Bits } from '../values/constants.ts';
import { compileRegex } from './regex-engine.ts';
import type { CompiledRegex, RegexMatch } from './regex-engine.ts';
import { arity, requireType, strict } from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';
import { exactInteger, signedInteger, sqlString } from '../values/values.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import { sparkDoubleString, sparkFloatString } from './expression-cast.ts';

const strings = new Set<SqlType>([
  'string', 'integer', 'bigint', 'decimal', 'double', 'boolean',
  'date', 'timestamp', 'timestamptz', 'unknown',
]);
const integers = new Set<SqlType>(['integer', 'unknown']);

function text(
  value: SqlValue | undefined,
  type?: SqlType,
  float?: boolean,
): string {
  if (value === undefined || value === null) {
    throw invalidArgument('Missing string argument');
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' && type === 'double') {
    return float ? sparkFloatString(value) : sparkDoubleString(value);
  }
  return sqlString(value);
}

function regex(pattern: string): CompiledRegex {
  const options = /^\(\?([imsu]+)\)/.exec(pattern);
  const source = pattern.slice(options?.[0]?.length ?? 0);
  try {
    const flags = new Set(options?.[1] ?? '');
    return compileRegex(source, {
      ignoreCase: flags.has('i'),
      unicodeCase: flags.has('u'),
      multiline: flags.has('m'),
      dotAll: flags.has('s'),
    });
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    throw invalidArgument(`Invalid regular expression: ${error.message}`);
  }
}

function group(match: RegexMatch, index: number): string {
  if (index < 0 || index >= match.length) {
    throw invalidArgument(`Regular expression group ${index} is out of range`);
  }
  return match[index] ?? '';
}

function replaceGroup(
  match: RegexMatch,
  replacement: string,
  maximum: number,
): string {
  const parts: string[] = [];
  let length = 0;
  let offset = 0;
  const append = (part: string) => {
    length += part.length;
    checkStringLength(length, maximum, 'regexp_replace');
    parts.push(part);
  };
  const tokens = /\\(.)|\$(\d+)|\$\{(\w+)\}|\$/gs;
  for (const token of replacement.matchAll(tokens)) {
    const index = requireValue(token.index, 'Missing replacement token index');
    append(replacement.slice(offset, index));
    const matched = requireValue(token[0], 'Missing replacement token');
    const escape = token[1];
    const number = token[2];
    const name = token[3];
    if (escape !== undefined) {
      append(escape);
    } else if (number !== undefined) {
      let groupLength = number.length;
      while (
        groupLength > 1 &&
        Number(number.slice(0, groupLength)) >= match.length
      ) {
        groupLength--;
      }
      append(group(match, Number(number.slice(0, groupLength))));
      append(number.slice(groupLength));
    } else if (name && match.groups && Object.hasOwn(match.groups, name)) {
      append(match.groups[name] ?? '');
    } else {
      throw invalidArgument('Invalid regular expression replacement group');
    }
    offset = index + matched.length;
  }
  append(replacement.slice(offset));
  return parts.join('');
}

function replaceLiteral(
  input: string,
  needle: string,
  replacement: string,
  maximum: number,
): string {
  checkStringLength(input.length, maximum, 'replace');
  if (!needle) {
    return input;
  }
  let outputLength = input.length;
  let offset = 0;
  while (true) {
    const index = input.indexOf(needle, offset);
    if (index < 0) {
      break;
    }
    outputLength += replacement.length - needle.length;
    checkStringLength(outputLength, maximum, 'replace');
    offset = index + needle.length;
  }
  return input.replaceAll(needle, () => replacement);
}

function replaceRegex(
  input: string,
  pattern: string,
  replacement: string,
  position: number,
  maximum: number,
): string {
  checkStringLength(input.length, maximum, 'regexp_replace');
  if (position < 1) {
    throw invalidArgument('REGEXP_REPLACE position must be positive');
  }
  const start = Array.from(input)
    .slice(0, position - 1)
    .join('').length;
  if (position > 1 && start === input.length) {
    return input;
  }
  const result: string[] = [];
  let resultLength = 0;
  const append = (part: string) => {
    resultLength += part.length;
    checkStringLength(resultLength, maximum, 'regexp_replace');
    result.push(part);
  };
  let offset = start;
  append(input.slice(0, start));
  for (const match of regex(pattern).matchAll(input.slice(start))) {
    const index = start + requireValue(match.index, 'Missing match index');
    append(input.slice(offset, index));
    append(replaceGroup(match, replacement, maximum));
    offset = index + requireValue(match[0], 'Missing match text').length;
  }
  append(input.slice(offset));
  return result.join('');
}

function split(input: string, pattern: string, limit: number): SqlValue {
  if (!pattern && !input) {
    return { kind: 'list', elements: [''] };
  }
  const elements: string[] = [];
  let offset = 0;
  for (const match of regex(pattern).matchAll(input)) {
    const index = requireValue(match.index, 'Missing match index');
    const length = requireValue(match[0], 'Missing match text').length;
    if (!pattern && index === input.length) {
      break;
    }
    if (index === 0 && length === 0) {
      continue;
    }
    if (limit > 0 && elements.length === limit - 1) {
      break;
    }
    elements.push(input.slice(offset, index));
    offset = index + length;
  }
  elements.push(input.slice(offset));
  return { kind: 'list', elements };
}

function optionalInteger(
  value: SqlValue | undefined,
  fallback: number,
): number {
  return value === undefined
    ? fallback
    : Number(signedInteger(exactInteger(value), signed32Bits));
}

export function regexCall(
  name: string,
  args: readonly SqlType[],
  maximum = defaultMaxStringLength,
  floatArguments?: readonly boolean[],
): ScalarCall | undefined {
  switch (name) {
    case 'replace':
      arity(name, args, 2, 3);
      requireType(name, args, strings, 'string');
      return strict('string', ([input, search, replacement = '']) => {
        const needle = text(search, args[1], floatArguments?.[1]);
        return replaceLiteral(
          text(input, args[0], floatArguments?.[0]),
          needle,
          text(replacement, args[2], floatArguments?.[2]),
          maximum,
        );
      });
    case 'regexp':
    case 'rlike':
    case 'regexp_like':
    case 'regexp_count':
    case 'regexp_substr':
      arity(name, args, 2);
      requireType(name, args, strings, 'string');
      if (name === 'regexp_count') {
        return strict(
          'integer',
          ([input, pattern]) =>
            regex(text(pattern, args[1], floatArguments?.[1])).count(
              text(input, args[0], floatArguments?.[0]),
            ),
        );
      }
      if (name === 'regexp_substr') {
        return strict(
          'string',
          ([input, pattern]) => {
            const match = regex(
              text(pattern, args[1], floatArguments?.[1]),
            ).matchAll(text(input, args[0], floatArguments?.[0])).next();
            return match.done ? null : match.value[0] || null;
          },
        );
      }
      return strict('boolean', ([input, pattern]) =>
        regex(text(pattern, args[1], floatArguments?.[1])).test(
          text(input, args[0], floatArguments?.[0]),
        ),
      );
    case 'regexp_extract':
    case 'regexp_extract_all':
    case 'split':
      arity(name, args, 2, 3);
      requireType(name, args.slice(0, 2), strings, 'string');
      requireType(name, args.slice(2), integers, 'integer');
      if (name === 'split') {
        return strict('list', ([input, pattern, limit]) =>
          split(
            text(input, args[0], floatArguments?.[0]),
            text(pattern, args[1], floatArguments?.[1]),
            optionalInteger(limit, -1),
          ),
        );
      }
      if (name === 'regexp_extract_all') {
        return strict('list', ([input, pattern, index]) => {
          return {
            kind: 'list',
            elements: Array.from(
              regex(text(pattern, args[1], floatArguments?.[1])).matchAll(
                text(input, args[0], floatArguments?.[0]),
              ),
              (match) => group(match, optionalInteger(index, 1)),
            ),
          };
        });
      }
      return strict('string', ([input, pattern, index]) => {
        const match = regex(
          text(pattern, args[1], floatArguments?.[1]),
        ).matchAll(text(input, args[0], floatArguments?.[0])).next();
        return match.done ? '' : group(match.value, optionalInteger(index, 1));
      });
    case 'regexp_replace':
      arity(name, args, 3, 4);
      requireType(name, args.slice(0, 3), strings, 'string');
      requireType(name, args.slice(3), integers, 'integer');
      return strict('string', ([input, pattern, replacement, position]) =>
        replaceRegex(
          text(input, args[0], floatArguments?.[0]),
          text(pattern, args[1], floatArguments?.[1]),
          text(replacement, args[2], floatArguments?.[2]),
          optionalInteger(position, 1),
          maximum,
        ),
      );
  }
}
