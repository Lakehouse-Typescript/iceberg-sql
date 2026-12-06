import { invalidArgument } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import { escapeRegExp } from '../shared/regexp.ts';
import { compileRegex } from './regex-engine.ts';
import type { CompiledRegex } from './regex-engine.ts';
import type { Expr } from '../parser/ast.ts';
import type { Evaluate } from './expression-columns.ts';

function likePattern(
  pattern: string,
  escape: string,
  ignoreCase: boolean,
): CompiledRegex {
  const tokens: string[] = [];
  const characters = Array.from(pattern);
  for (let index = 0; index < characters.length; index++) {
    let char = requireValue(
      characters[index],
      'Missing LIKE pattern character',
    );
    if (char === escape) {
      char = characters[++index] ?? '';
      if (!char) {
        throw invalidArgument('Invalid escape sequence in LIKE pattern');
      }
      if (char !== escape && char !== '%' && char !== '_') {
        throw invalidArgument('Invalid escape sequence in LIKE pattern');
      }
    } else if (char === '%' || char === '_') {
      tokens.push(char === '%' ? '.*' : '.');
      continue;
    }
    tokens.push(escapeRegExp(char));
  }
  try {
    return compileRegex(`\\A(?:${tokens.join('')})\\z`, {
      ignoreCase,
      unicodeCase: ignoreCase,
      multiline: false,
      dotAll: true,
    });
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    throw invalidArgument(`Invalid LIKE pattern: ${error.message}`);
  }
}

function constantLike(
  pattern: string,
  escape: string,
  ignoreCase: boolean,
): (value: string) => boolean {
  if (
    ignoreCase ||
    pattern.includes(escape) ||
    pattern.includes('_') ||
    /[\uD800-\uDFFF]/.test(pattern)
  ) {
    const regex = likePattern(pattern, escape, ignoreCase);
    return (value) => regex.test(value);
  }
  if (!pattern.includes('%')) {
    return (value) => value === pattern;
  }
  const segments = pattern.split('%');
  const prefix = requireValue(segments.shift(), 'Missing LIKE prefix');
  const suffix = requireValue(segments.pop(), 'Missing LIKE suffix');
  const middle = segments.filter(Boolean);
  return (value) => {
    const end = value.length - suffix.length;
    if (
      end < prefix.length ||
      !value.startsWith(prefix) ||
      !value.endsWith(suffix)
    ) {
      return false;
    }
    let offset = prefix.length;
    for (const segment of middle) {
      const index = value.indexOf(segment, offset);
      if (index < 0 || index + segment.length > end) {
        return false;
      }
      offset = index + segment.length;
    }
    return true;
  };
}

export function likeEvaluator<Input>(
  op: 'LIKE' | 'NOT LIKE' | 'ILIKE' | 'NOT ILIKE',
  expression: Extract<Expr, { type: 'binary' }>,
  left: Evaluate<Input>,
  right: Evaluate<Input>,
  escapeValue?: Evaluate<Input>,
): Evaluate<Input> {
  const ignoreCase = op.endsWith('ILIKE');
  const negate = op.startsWith('NOT');
  let staticEscape: string | undefined;
  if (expression.escape?.type === 'string') {
    staticEscape = expression.escape.value;
  } else if (expression.escape === undefined) {
    staticEscape = '\\';
  }
  const normalizedPattern = (pattern: string) =>
    ignoreCase ? pattern.toLowerCase() : pattern;
  const normalizedValue = (value: string) =>
    ignoreCase ? value.toLowerCase() : value;
  const constant = expression.right.type === 'string' &&
    staticEscape !== undefined
    ? constantLike(
      normalizedPattern(expression.right.value), staticEscape, false,
    )
    : undefined;
  if (constant) {
    return (row) => {
      const value = left(row);
      if (value === null) {
        return null;
      }
      if (typeof value !== 'string') {
        throw invalidArgument('LIKE expects string operands');
      }
      return constant(normalizedValue(value)) !== negate;
    };
  }
  return (row) => {
    const value = left(row);
    const pattern = right(row);
    const escape = escapeValue ? escapeValue(row) : staticEscape ?? '\\';
    if (value === null || pattern === null || escape === null) {
      return null;
    }
    if (
      typeof value !== 'string' ||
      typeof pattern !== 'string' ||
      typeof escape !== 'string'
    ) {
      throw invalidArgument('LIKE expects string operands');
    }
    if (Array.from(escape).length !== 1) {
      throw invalidArgument('LIKE ESCAPE requires a single character');
    }
    return likePattern(normalizedPattern(pattern), escape, false)
      .test(normalizedValue(value)) !== negate;
  };
}
