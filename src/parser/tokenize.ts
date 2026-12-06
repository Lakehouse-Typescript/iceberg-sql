import { SqlSyntaxError } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import { SqlLimitError } from '../runtime/limits.ts';
import { identifierKey } from './identifiers.ts';
import {
  hexadecimalRadix,
  octalRadix,
} from '../shared/numeric-constants.ts';
import {
  extendedUnicodeEscapeDigits, maximumUnicodeCodePoint, unicodeEscapeDigits,
} from '../shared/unicode-constants.ts';

export interface Token {
  readonly kind:
    | 'word'
    | 'identifier'
    | 'string'
    | 'number'
    | 'parameter'
    | 'symbol'
    | 'end';
  readonly text: string;
  readonly offset: number;
  readonly end: number;
}

const whitespace = /\s+/uy;
const word = /[\p{L}_][\p{L}\p{N}_$]*/uy;
const number = /\d+l|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?(?:bd|d|f)?/iy;
const parameter = /\$[0-9]+/y;
const dollarQuote = /\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/uy;
const doubleSymbols = new Set(['<=', '>=', '<>', '!=', '::', '=>', '||']);
const singleSymbols = '(),.;=<>+-*/%[]:';
const stringEscapes: Readonly<Record<string, string>> = {
  b: '\b',
  n: '\n',
  r: '\r',
  t: '\t',
  Z: '\x1a',
};

function matched(
  pattern: RegExp,
  sql: string,
  offset: number,
): string | undefined {
  pattern.lastIndex = offset;
  return pattern.exec(sql)?.[0];
}

function skipComment(sql: string, offset: number): number {
  let depth = 1;
  let cursor = offset + 2;
  while (cursor < sql.length && depth) {
    const delimiter = sql.slice(cursor, cursor + 2);
    if (delimiter === '/*' || delimiter === '*/') {
      depth += delimiter === '/*' ? 1 : -1;
      cursor += 2;
    } else {
      cursor++;
    }
  }
  if (depth) {
    throw new SqlSyntaxError(
      sql, offset, 'Unterminated block comment', sql.length,
    );
  }
  return cursor;
}

function readQuoted(
  sql: string,
  offset: number,
  quote: string,
  prefix: 'escape' | 'raw' | undefined,
  doubleQuotedIdentifiers: boolean,
): Token {
  const kind = quote === '`' ||
      (quote === '"' && doubleQuotedIdentifiers)
    ? 'identifier'
    : 'string';
  let text = '';
  let cursor = offset + (prefix ? 2 : 1);
  while (cursor < sql.length) {
    const character = sql.charAt(cursor++);
    if (kind === 'string' && prefix !== 'raw' && character === '\\') {
      if (cursor === sql.length) {
        break;
      }
      const escapeCode = sql.charAt(cursor++);
      if (prefix === 'escape' && /[0-7xuU]/.test(escapeCode)) {
        throw new SqlSyntaxError(
          sql,
          cursor - 2,
          'Unsupported escape sequence',
          cursor,
        );
      }
      const unescaped = readEscape(sql, cursor - 1, escapeCode);
      text += unescaped.text;
      cursor = unescaped.end;
    } else if (character !== quote) {
      text += character;
    } else if (sql[cursor] === quote) {
      text += quote;
      cursor++;
    } else {
      if (kind === 'identifier' && !text) {
        throw new SqlSyntaxError(
          sql, offset, 'Empty quoted identifier', cursor,
        );
      }
      return { kind, text, offset, end: cursor };
    }
  }
  throw new SqlSyntaxError(sql, offset, `Unterminated ${kind}`, sql.length);
}

function readEscape(
  sql: string,
  offset: number,
  escape: string,
): { text: string; end: number } {
  const end = offset + 1;
  if (escape === 'u' || escape === 'U') {
    const length =
      escape === 'u' ? unicodeEscapeDigits : extendedUnicodeEscapeDigits;
    const digits = sql.slice(end, end + length);
    if (digits.length === length && /^[\da-f]+$/i.test(digits)) {
      const codePoint = Number.parseInt(digits, hexadecimalRadix);
      if (codePoint > maximumUnicodeCodePoint) {
        throw new SqlSyntaxError(
          sql, offset, 'Invalid Unicode escape', end + length,
        );
      }
      return { text: String.fromCodePoint(codePoint), end: end + length };
    }
  }
  const octal = sql.slice(offset, offset + 3);
  if (/^[0-3][0-7]{2}$/.test(octal)) {
    return {
      text: String.fromCharCode(Number.parseInt(octal, octalRadix)),
      end: offset + octal.length,
    };
  }
  if (escape === '0') {
    return { text: '\0', end };
  }
  if (escape === '%' || escape === '_') {
    return { text: '\\' + escape, end };
  }
  return { text: stringEscapes[escape] ?? escape, end };
}

function readDollar(sql: string, offset: number): Token | undefined {
  const text = matched(parameter, sql, offset);
  if (text) {
    const end = offset + text.length;
    const suffix = matched(word, sql, end);
    if (suffix || sql[end] === '$') {
      throw new SqlSyntaxError(
        sql, offset, 'Invalid positional parameter',
        end + (suffix?.length ?? 1),
      );
    }
    return { kind: 'parameter', text, offset, end };
  }
  const delimiter = matched(dollarQuote, sql, offset);
  if (!delimiter) {
    return;
  }
  const start = offset + delimiter.length;
  const end = sql.indexOf(delimiter, start);
  if (end < 0) {
    throw new SqlSyntaxError(
      sql,
      offset,
      'Unterminated dollar-quoted string',
      sql.length,
    );
  }
  return {
    kind: 'string', text: sql.slice(start, end), offset,
    end: end + delimiter.length,
  };
}

function readSimple(
  sql: string,
  offset: number,
  char: string,
  pair: string,
): Token {
  const numeric = matched(number, sql, offset);
  if (numeric) {
    const end = offset + numeric.length;
    const suffix = matched(word, sql, end);
    if (suffix || (sql[end] === '.' && /\d/.test(sql[end + 1] ?? ''))) {
      throw new SqlSyntaxError(
        sql, end, 'Invalid numeric literal', end + (suffix?.length ?? 1),
      );
    }
    return { kind: 'number', text: numeric, offset, end };
  }
  const identifier = matched(word, sql, offset);
  if (identifier) {
    return {
      kind: 'word', text: identifierKey(identifier), offset,
      end: offset + identifier.length,
    };
  }
  let symbol = char;
  if (pair === '<=' && sql[offset + 2] === '>') {
    symbol = '<=>';
  } else if (doubleSymbols.has(pair)) {
    symbol = pair;
  }
  if (!singleSymbols.includes(char) && symbol === char) {
    const unexpected = String.fromCodePoint(
      requireValue(sql.codePointAt(offset), 'Missing unexpected SQL character'),
    );
    throw new SqlSyntaxError(
      sql,
      offset,
      `Unexpected character ${JSON.stringify(unexpected)}`,
      offset + unexpected.length,
    );
  }
  return {
    kind: 'symbol', text: symbol, offset,
    end: offset + symbol.length,
  };
}

export function tokenize(
  sql: string,
  maxSqlTokens?: number,
  doubleQuotedIdentifiers = false,
): Token[] {
  const tokens: Token[] = [];
  let cursor = 0;
  while (cursor < sql.length) {
    const offset = cursor;
    const char = sql.charAt(offset);
    const pair = sql.slice(offset, offset + 2);
    const space = matched(whitespace, sql, offset);
    if (space) {
      cursor += space.length;
      continue;
    }
    if (pair === '--') {
      cursor += 2;
      while (
        cursor < sql.length &&
        sql[cursor] !== '\n' &&
        sql[cursor] !== '\r'
      ) {
        cursor++;
      }
      continue;
    }
    if (pair === '/*') {
      cursor = skipComment(sql, offset);
      continue;
    }
    if (maxSqlTokens !== undefined && tokens.length >= maxSqlTokens) {
      throw new SqlLimitError(
        'maxSqlTokens', maxSqlTokens, tokens.length + 1,
        `SQL exceeded its token limit of ${maxSqlTokens}`, 'Parser',
      );
    }
    const after = sql[offset + 1];
    let prefix: 'escape' | 'raw' | undefined;
    if (/[Ee]/.test(char) && after === "'") {
      prefix = 'escape';
    } else if (/[Rr]/.test(char) && (after === "'" || after === '"')) {
      prefix = 'raw';
    }
    if (char === "'" || char === '"' || char === '`' || prefix) {
      const quote = prefix ? sql.charAt(offset + 1) : char;
      const scanned = readQuoted(
        sql, offset, quote, prefix, doubleQuotedIdentifiers,
      );
      tokens.push(scanned);
      cursor = scanned.end;
      continue;
    }
    const dollar = char === '$' ? readDollar(sql, offset) : undefined;
    const scanned = dollar ?? readSimple(sql, offset, char, pair);
    tokens.push(scanned);
    cursor = scanned.end;
  }
  tokens.push({ kind: 'end', text: '', offset: sql.length, end: sql.length });
  return tokens;
}
