export interface Token {
  readonly kind: 'word' | 'identifier' | 'string' | 'number' | 'parameter' | 'symbol' | 'end';
  readonly text: string;
  readonly offset: number;
}

export class SqlSyntaxError extends SyntaxError {
  readonly offset: number;
  readonly line: number;
  readonly column: number;

  constructor(sql: string, offset: number, message: string) {
    const before = sql.slice(0, offset);
    const line = before.split('\n').length;
    const column = offset - before.lastIndexOf('\n');
    super(`${message} at line ${line}, column ${column}`);
    this.name = 'SqlSyntaxError';
    this.offset = offset;
    this.line = line;
    this.column = column;
  }
}

const whitespace = /\s+/uy;
const word = /[\p{L}_][\p{L}\p{N}_$]*/uy;
const number = /(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/iy;
const parameter = /\$[0-9]+/y;
const dollarQuote = /\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/uy;
const doubleSymbols = new Set(['<=', '>=', '<>', '!=', '::']);
const singleSymbols = '(),.;=<>+-*/%';
const stringEscapes: Readonly<Record<string, string>> = {
  b: '\b', f: '\f', n: '\n', r: '\r', t: '\t',
};

function matched(pattern: RegExp, sql: string, offset: number): string | undefined {
  pattern.lastIndex = offset;
  return pattern.exec(sql)?.[0];
}

export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let cursor = 0;
  while (cursor < sql.length) {
    const offset = cursor;
    const char = sql[offset];
    const pair = sql.slice(offset, offset + 2);
    const space = matched(whitespace, sql, offset);
    if (space) {
      cursor += space.length;
      continue;
    }
    if (pair === '--') {
      cursor += 2;
      while (cursor < sql.length && sql[cursor] !== '\n' && sql[cursor] !== '\r') cursor++;
      continue;
    }
    if (pair === '/*') {
      let depth = 1;
      cursor += 2;
      while (cursor < sql.length && depth) {
        const delimiter = sql.slice(cursor, cursor + 2);
        if (delimiter === '/*' || delimiter === '*/') {
          depth += delimiter === '/*' ? 1 : -1;
          cursor += 2;
        } else cursor++;
      }
      if (depth) throw new SqlSyntaxError(sql, offset, 'Unterminated block comment');
      continue;
    }
    const escapedQuote = (char === 'E' || char === 'e') && sql[offset + 1] === "'";
    if (char === "'" || char === '"' || escapedQuote) {
      const quote = escapedQuote ? "'" : char;
      let text = '';
      let closed = false;
      cursor += escapedQuote ? 2 : 1;
      while (cursor < sql.length) {
        const next = sql[cursor++];
        if (escapedQuote && next === '\\') {
          if (cursor === sql.length) break;
          const escape = sql[cursor++];
          if (/[0-7xuU]/.test(escape)) throw new SqlSyntaxError(sql, cursor - 2, 'Unsupported escape sequence');
          text += stringEscapes[escape] ?? escape;
        } else if (next !== quote) text += next;
        else if (sql[cursor] === quote) {
          text += quote;
          cursor++;
        } else {
          closed = true;
          break;
        }
      }
      if (!closed) throw new SqlSyntaxError(sql, offset, quote === "'" ? 'Unterminated string' : 'Unterminated identifier');
      if (quote === '"' && !text) throw new SqlSyntaxError(sql, offset, 'Empty quoted identifier');
      tokens.push({ kind: quote === "'" ? 'string' : 'identifier', text, offset });
      continue;
    }
    if (char === '$') {
      const text = matched(parameter, sql, offset);
      if (text) {
        if (matched(word, sql, offset + text.length) || sql[offset + text.length] === '$') {
          throw new SqlSyntaxError(sql, offset, 'Invalid positional parameter');
        }
        tokens.push({ kind: 'parameter', text, offset });
        cursor += text.length;
        continue;
      }
      const delimiter = matched(dollarQuote, sql, offset);
      if (delimiter) {
        const end = sql.indexOf(delimiter, offset + delimiter.length);
        if (end < 0) throw new SqlSyntaxError(sql, offset, 'Unterminated dollar-quoted string');
        tokens.push({ kind: 'string', text: sql.slice(offset + delimiter.length, end), offset });
        cursor = end + delimiter.length;
        continue;
      }
    }
    const numeric = matched(number, sql, offset);
    if (numeric) {
      cursor += numeric.length;
      if (matched(word, sql, cursor) || sql[cursor] === '.' && /\d/.test(sql[cursor + 1] ?? '')) {
        throw new SqlSyntaxError(sql, cursor, 'Invalid numeric literal');
      }
      tokens.push({ kind: 'number', text: numeric, offset });
      continue;
    }
    const identifier = matched(word, sql, offset);
    if (identifier) {
      tokens.push({ kind: 'word', text: identifier.toLowerCase(), offset });
      cursor += identifier.length;
      continue;
    }
    const symbol = doubleSymbols.has(pair) ? pair : singleSymbols.includes(char) ? char : undefined;
    if (!symbol) throw new SqlSyntaxError(sql, offset, `Unexpected character ${JSON.stringify(char)}`);
    tokens.push({ kind: 'symbol', text: symbol, offset });
    cursor += symbol.length;
  }
  tokens.push({ kind: 'end', text: '', offset: sql.length });
  return tokens;
}
