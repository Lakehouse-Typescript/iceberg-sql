import { invalidArgument } from '../shared/errors.ts';
import { signed32Bits } from '../values/constants.ts';
import { compileRegex } from './regex-engine.ts';
import type { CompiledRegex, RegexMatch } from './regex-engine.ts';
import { arity, requireType, strict } from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';
import { exactInteger, signedInteger } from '../values/values.ts';
import type { SqlType, SqlValue } from '../values/values.ts';

const strings = new Set<SqlType>(['string', 'unknown']);
const integers = new Set<SqlType>(['integer', 'unknown']);

function text(value: SqlValue | undefined): string {
  if (typeof value !== 'string') {
    throw invalidArgument('Expected a string argument');
  }
  return value;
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
    const message = error instanceof Error ? error.message : String(error);
    throw invalidArgument(`Invalid regular expression: ${message}`);
  }
}

function group(match: RegexMatch, index: number): string {
  if (index < 0 || index >= match.length) {
    throw invalidArgument(`Regular expression group ${index} is out of range`);
  }
  return match[index] ?? '';
}

function replaceGroup(match: RegexMatch, replacement: string): string {
  return replacement.replace(
    /\\(.)|\$(\d+)|\$\{(\w+)\}|\$/gs,
    (
      _token,
      escape: string | undefined,
      number: string | undefined,
      name: string | undefined,
    ) => {
      if (escape !== undefined) {
        return escape;
      }
      if (number !== undefined) {
        let length = number.length;
        while (
          length > 1 &&
          Number(number.slice(0, length)) >= match.length
        ) {
          length--;
        }
        return (
          group(match, Number(number.slice(0, length))) + number.slice(length)
        );
      }
      if (name && match.groups && Object.hasOwn(match.groups, name)) {
        return match.groups[name] ?? '';
      }
      throw invalidArgument('Invalid regular expression replacement group');
    },
  );
}

function replaceRegex(
  input: string,
  pattern: string,
  replacement: string,
  position: number,
): string {
  if (position < 1) {
    throw invalidArgument('REGEXP_REPLACE position must be positive');
  }
  const start = Array.from(input)
    .slice(0, position - 1)
    .join('').length;
  if (position > 1 && start === input.length) {
    return input;
  }
  let result = '';
  let offset = start;
  for (const match of regex(pattern).matchAll(input.slice(start))) {
    const index = start + (match.index ?? 0);
    result += input.slice(offset, index) + replaceGroup(match, replacement);
    offset = index + (match[0]?.length ?? 0);
  }
  return input.slice(0, start) + result + input.slice(offset);
}

function split(input: string, pattern: string, limit: number): SqlValue {
  if (!pattern && !input) {
    return { kind: 'list', elements: [''] };
  }
  const elements: string[] = [];
  let offset = 0;
  for (const match of regex(pattern).matchAll(input)) {
    const index = match.index ?? 0;
    const length = match[0]?.length ?? 0;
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
): ScalarCall | undefined {
  switch (name) {
    case 'replace':
      arity(name, args, 2, 3);
      requireType(name, args, strings, 'string');
      return strict('string', ([input, search, replacement = '']) => {
        const needle = text(search);
        return needle
          ? text(input).replaceAll(needle, () => text(replacement))
          : text(input);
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
          ([input, pattern]) => regex(text(pattern)).count(text(input)),
        );
      }
      if (name === 'regexp_substr') {
        return strict(
          'string',
          ([input, pattern]) => {
            const match = regex(text(pattern)).matchAll(text(input)).next();
            return match.done ? null : match.value[0] || null;
          },
        );
      }
      return strict('boolean', ([input, pattern]) =>
        regex(text(pattern)).test(text(input)),
      );
    case 'regexp_extract':
    case 'regexp_extract_all':
    case 'split':
      arity(name, args, 2, 3);
      requireType(name, args.slice(0, 2), strings, 'string');
      requireType(name, args.slice(2), integers, 'integer');
      if (name === 'split') {
        return strict('list', ([input, pattern, limit]) =>
          split(text(input), text(pattern), optionalInteger(limit, -1)),
        );
      }
      if (name === 'regexp_extract_all') {
        return strict('list', ([input, pattern, index]) => {
          return {
            kind: 'list',
            elements: Array.from(
              regex(text(pattern)).matchAll(text(input)),
              (match) => group(match, optionalInteger(index, 1)),
            ),
          };
        });
      }
      return strict('string', ([input, pattern, index]) => {
        const match = regex(text(pattern)).matchAll(text(input)).next();
        return match.done ? '' : group(match.value, optionalInteger(index, 1));
      });
    case 'regexp_replace':
      arity(name, args, 3, 4);
      requireType(name, args.slice(0, 3), strings, 'string');
      requireType(name, args.slice(3), integers, 'integer');
      return strict('string', ([input, pattern, replacement, position]) =>
        replaceRegex(
          text(input),
          text(pattern),
          text(replacement),
          optionalInteger(position, 1),
        ),
      );
  }
}
