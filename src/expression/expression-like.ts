import { invalidArgument } from '../shared/errors.ts';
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
  for (let index = 0; index < pattern.length; index++) {
    let char = pattern.charAt(index);
    if (char === escape) {
      char = pattern.charAt(++index);
      if (char !== escape && char !== '%' && char !== '_') {
        throw invalidArgument('Invalid escape sequence in LIKE pattern');
      }
    } else if (char === '%' || char === '_') {
      tokens.push(char === '%' ? '.*' : '.');
      continue;
    }
    tokens.push(char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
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
  const prefix = segments.shift() ?? '';
  const suffix = segments.pop() ?? '';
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
): Evaluate<Input> {
  const ignoreCase = op.endsWith('ILIKE');
  const negate = op.startsWith('NOT');
  const escape = expression.escape ?? '\\';
  const normalizedPattern = (pattern: string) =>
    ignoreCase ? pattern.toLowerCase() : pattern;
  const normalizedValue = (value: string) =>
    ignoreCase ? value.toLowerCase() : value;
  const constant =
    expression.right.type === 'string'
      ? constantLike(normalizedPattern(expression.right.value), escape, false)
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
    if (value === null || pattern === null) {
      return null;
    }
    if (typeof value !== 'string' || typeof pattern !== 'string') {
      throw invalidArgument('LIKE expects string operands');
    }
    return likePattern(normalizedPattern(pattern), escape, false)
      .test(normalizedValue(value)) !== negate;
  };
}
