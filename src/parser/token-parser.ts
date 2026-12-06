import type { JoinType, Name, QName } from './ast.ts';
import { SqlError, SqlSyntaxError } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import { tokenize } from './tokenize.ts';
import type { Token } from './tokenize.ts';
import { maximumSqlNestingDepth } from './parser-limits.ts';
import { isoDateLength } from '../values/constants.ts';

const reserved = new Set([
  'select',
  'from',
  'where',
  'group',
  'by',
  'having',
  'order',
  'limit',
  'offset',
  'fetch',
  'asc',
  'as',
  'and',
  'or',
  'div',
  'rlike',
  'not',
  'in',
  'like',
  'ilike',
  'between',
  'is',
  'null',
  'true',
  'false',
  'case',
  'when',
  'then',
  'else',
  'end',
  'exists',
  'cast',
  'with',
  'recursive',
  'distinct',
  'all',
  'union',
  'intersect',
  'except',
  'cross',
  'inner',
  'full',
  'outer',
  'join',
  'on',
  'using',
  'natural',
  'over',
  'window',
  'for',
  'within',
  'lateral',
  'insert',
  'into',
  'returning',
]);

export function qualified(parts: string[]): QName {
  const name = parts.pop();
  if (name === undefined) {
    throw new SqlError('INTERNAL_ERROR', 'Expected an identifier');
  }
  return parts.length
    ? {
        name,
        schema: parts.join('.'),
        ...(parts.length > 1 && { path: parts }),
      }
    : { name };
}

export abstract class TokenParser {
  protected readonly sql: string;

  readonly #tokens: Token[];

  protected position = 0;

  #depth = 0;
  #currentDate: string | undefined;
  #currentTimestamp: string | undefined;

  constructor(
    sql: string,
    maxSqlTokens?: number,
    doubleQuotedIdentifiers = false,
  ) {
    this.sql = sql;
    this.#tokens = tokenize(sql, maxSqlTokens, doubleQuotedIdentifiers);
  }

  protected currentDate(): string {
    return this.#currentDate ??= this.currentTimestamp()
      .slice(0, isoDateLength);
  }

  protected currentTimestamp(): string {
    return this.#currentTimestamp ??= new Date().toISOString();
  }

  protected peek(ahead = 0): Token {
    return requireValue(
      this.#tokens[
        Math.min(this.position + ahead, this.#tokens.length - 1)
      ],
      'Missing current SQL token',
    );
  }

  protected has(text: string, ahead = 0): boolean {
    const token = this.peek(ahead);
    return (
      (token.kind === 'word' || token.kind === 'symbol') &&
      token.text === text
    );
  }

  protected take(text: string): boolean {
    if (!this.has(text)) {
      return false;
    }
    this.position++;
    return true;
  }

  protected expect(text: string): void {
    if (!this.take(text)) {
      this.error('Expected ' + text.toUpperCase());
    }
  }

  protected error(message: string): never {
    const { offset, end } = this.peek();
    throw new SqlSyntaxError(this.sql, offset, message, end);
  }

  protected list<T>(next: () => T): T[] {
    const items = [next()];
    while (this.take(',')) {
      items.push(next());
    }
    return items;
  }

  protected stringProperties(): Record<string, string> {
    this.expect('(');
    const entries = this.list<[string, string]>(() => {
      const key = this.string();
      this.expect('=');
      return [key, this.string()];
    });
    this.expect(')');
    if (new Set(entries.map(([key]) => key)).size !== entries.length) {
      this.error('Duplicate table property');
    }
    return Object.fromEntries(entries);
  }

  protected canName(): boolean {
    const token = this.peek();
    return (
      token.kind === 'identifier' ||
      (token.kind === 'word' && !reserved.has(token.text))
    );
  }

  protected name(): Name {
    if (!this.canName()) {
      this.error('Expected an identifier');
    }
    const token = this.peek();
    this.position++;
    return {
      name: token.kind === 'word'
        ? this.sql.slice(token.offset, token.end)
        : token.text,
    };
  }

  protected qname(): QName {
    const parts = [this.name().name];
    while (this.take('.')) {
      parts.push(this.name().name);
    }
    return qualified(parts);
  }

  protected alias(): Name | undefined {
    if (this.take('as') || this.canName()) {
      return this.name();
    }
  }

  protected sourceAlias(): Name | undefined {
    const joinStarts = [
      ['join'],
      ['inner', 'join'],
      ['cross', 'join'],
      ['semi', 'join'],
      ['anti', 'join'],
      ['left', 'join'],
      ['left', 'semi', 'join'],
      ['left', 'anti', 'join'],
      ['left', 'outer', 'join'],
      ['right', 'join'],
      ['right', 'outer', 'join'],
      ['full', 'join'],
      ['full', 'outer', 'join'],
    ];
    if (joinStarts.some((sequence) =>
      sequence.every((keyword, index) => this.has(keyword, index))
    )) {
      return;
    }
    return this.alias();
  }

  protected joinType(): JoinType | undefined {
    if (this.take('join')) {
      return 'INNER JOIN';
    }
    const types: readonly (readonly [string, JoinType])[] = [
      ['inner', 'INNER JOIN'],
      ['cross', 'CROSS JOIN'],
      ['semi', 'SEMI JOIN'],
      ['anti', 'ANTI JOIN'],
      ['left', 'LEFT JOIN'],
      ['right', 'RIGHT JOIN'],
      ['full', 'FULL JOIN'],
    ];
    for (const [first, type] of types) {
      if (!this.take(first)) {
        continue;
      }
      let outer = false;
      if (first === 'left' || first === 'right' || first === 'full') {
        outer = this.take('outer');
      }
      if (first === 'left' && this.has('semi')) {
        if (outer) {
          this.error('OUTER is not valid for SEMI JOIN');
        }
        this.position++;
        this.expect('join');
        return 'SEMI JOIN';
      }
      if (first === 'left' && this.has('anti')) {
        if (outer) {
          this.error('OUTER is not valid for ANTI JOIN');
        }
        this.position++;
        this.expect('join');
        return 'ANTI JOIN';
      }
      if (first === 'semi') {
        this.expect('join');
        return 'SEMI JOIN';
      }
      if (first === 'anti') {
        this.expect('join');
        return 'ANTI JOIN';
      }
      this.expect('join');
      return type;
    }
  }

  protected columnNames(): Name[] | undefined {
    if (!this.take('(')) {
      return;
    }
    const names = this.list(() => this.name());
    this.expect(')');
    return names;
  }

  protected nested<T>(next: () => T): T {
    if (this.#depth >= maximumSqlNestingDepth) {
      this.error(`SQL nesting exceeds ${maximumSqlNestingDepth} levels`);
    }
    this.#depth++;
    try {
      return next();
    } finally {
      this.#depth--;
    }
  }

  protected string(): string {
    const token = this.peek();
    if (token.kind !== 'string') {
      return this.error('Expected a string literal');
    }
    this.position++;
    let text = token.text;
    while (this.peek().kind === 'string') {
      text += this.peek().text;
      this.position++;
    }
    return text;
  }

  protected ifNotExists(): boolean {
    if (!this.take('if')) {
      return false;
    }
    this.expect('not');
    this.expect('exists');
    return true;
  }

  protected skipSemicolons(): void {
    while (this.has(';')) {
      this.position++;
    }
  }
}
