import type { BinaryOp, DataType, Expr, ExprCall, From, InsertStatement, Join, JoinType, Name, OrderBy, QName, SelectFromStatement, SelectStatement, Statement, UnaryOp, WithStatement } from './ast.ts';
import { SqlSyntaxError, tokenize } from './tokenize.ts';
import type { Token } from './tokenize.ts';

const reserved = new Set([
  'select', 'from', 'where', 'group', 'by', 'having', 'order', 'limit', 'offset', 'fetch',
  'asc', 'desc', 'as', 'and', 'or', 'not', 'in', 'like', 'ilike', 'between', 'is',
  'null', 'true', 'false', 'case', 'when', 'then', 'else', 'end', 'exists', 'cast',
  'with', 'recursive', 'values', 'distinct', 'all', 'union', 'intersect', 'except',
  'cross', 'inner', 'left', 'right', 'full', 'outer', 'join', 'on', 'using', 'natural',
  'filter', 'window', 'over', 'for', 'within', 'lateral', 'insert', 'into', 'returning',
]);

const precedence = {
  OR: 1, AND: 2, IS: 4, '=': 5, '!=': 5, '<': 5, '<=': 5, '>': 5, '>=': 5,
  BETWEEN: 6, 'NOT BETWEEN': 6, IN: 6, 'NOT IN': 6, LIKE: 6, 'NOT LIKE': 6,
  ILIKE: 6, 'NOT ILIKE': 6, '+': 7, '-': 7, '*': 8, '/': 8, '%': 8,
} as const;
type Infix = keyof typeof precedence;

class Parser {
  readonly #sql: string;
  readonly #tokens: Token[];
  #position = 0;
  #depth = 0;

  constructor(sql: string) {
    this.#sql = sql;
    this.#tokens = tokenize(sql);
  }

  #peek(ahead = 0): Token {
    return this.#tokens[Math.min(this.#position + ahead, this.#tokens.length - 1)];
  }

  #has(text: string, ahead = 0): boolean {
    const token = this.#peek(ahead);
    return (token.kind === 'word' || token.kind === 'symbol') && token.text === text;
  }

  #take(text: string): boolean {
    if (!this.#has(text)) return false;
    this.#position++;
    return true;
  }

  #expect(text: string): void {
    if (!this.#take(text)) this.#error('Expected ' + text.toUpperCase());
  }

  #error(message: string): never {
    throw new SqlSyntaxError(this.#sql, this.#peek().offset, message);
  }

  #list<T>(next: () => T): T[] {
    const items = [next()];
    while (this.#take(',')) items.push(next());
    return items;
  }

  #canName(): boolean {
    const token = this.#peek();
    return token.kind === 'identifier' || token.kind === 'word' && !reserved.has(token.text);
  }

  #name(): Name {
    if (!this.#canName()) this.#error('Expected an identifier');
    return { name: this.#tokens[this.#position++].text };
  }

  #qname(): QName {
    const first = this.#name();
    return this.#take('.') ? { schema: first.name, ...this.#name() } : first;
  }

  #alias(): Name | undefined {
    if (this.#take('as') || this.#canName()) return this.#name();
  }

  #columnNames(): Name[] | undefined {
    if (!this.#take('(')) return;
    const names = this.#list(() => this.#name());
    this.#expect(')');
    return names;
  }

  #nested<T>(next: () => T): T {
    if (this.#depth >= 256) this.#error('SQL nesting exceeds 256 levels');
    this.#depth++;
    try {
      return next();
    } finally {
      this.#depth--;
    }
  }

  parse(): Statement {
    this.#skipSemicolons();
    const statement = this.#take('insert') ? this.#insert() : this.#query();
    this.#skipSemicolons();
    if (this.#peek().kind !== 'end') this.#error('Expected the end of the SQL statement');
    return statement;
  }

  #skipSemicolons(): void {
    while (this.#has(';')) this.#position++;
  }

  #insert(): InsertStatement {
    this.#expect('into');
    const target = this.#qname();
    const columns = this.#columnNames();
    return { type: 'insert', target, columns, source: this.#query() };
  }

  #startsQuery(): boolean {
    return this.#has('select') || this.#has('with') || this.#has('values');
  }

  #query(): SelectStatement {
    return this.#nested(() => {
      if (this.#take('select')) return this.#select();
      if (this.#take('with')) return this.#with();
      if (this.#take('values')) {
        const values = this.#list(() => {
          this.#expect('(');
          const fields = this.#list(() => this.#expression());
          this.#expect(')');
          return fields;
        });
        return { type: 'values', values };
      }
      return this.#error('Expected SELECT, WITH, or VALUES');
    });
  }

  #with(): WithStatement {
    const bind = this.#list(() => {
      const alias = this.#name();
      const columns = this.#columnNames();
      this.#expect('as');
      this.#expect('(');
      const statement = this.#query();
      this.#expect(')');
      return { alias, columns, statement };
    });
    return { type: 'with', bind, in: this.#query() };
  }

  #select(): SelectFromStatement {
    const distinct = this.#take('distinct') ? 'distinct' : undefined;
    if (!distinct) this.#take('all');
    const columns = this.#list(() => ({ expr: this.#expression(), alias: this.#alias() }));
    const from = this.#take('from') ? this.#from() : undefined;
    const where = this.#take('where') ? this.#expression() : undefined;
    let groupBy: Expr[] | undefined;
    if (this.#take('group')) {
      this.#expect('by');
      groupBy = this.#list(() => this.#expression());
    }
    const having = this.#take('having') ? this.#expression() : undefined;
    let orderBy: OrderBy[] | undefined;
    if (this.#take('order')) {
      this.#expect('by');
      orderBy = this.#list(() => this.#orderBy());
    }
    let limit: Expr | undefined;
    let offset: Expr | undefined;
    if (this.#take('limit') && !this.#take('all')) limit = this.#expression();
    if (this.#take('offset')) {
      offset = this.#expression();
      if (!this.#take('rows')) this.#take('row');
      if (!limit && this.#take('limit') && !this.#take('all')) limit = this.#expression();
    }
    return { type: 'select', columns, from, where, groupBy, having, orderBy, limit: limit || offset ? { limit, offset } : undefined, distinct };
  }

  #orderBy(): OrderBy {
    const by = this.#expression();
    const order = this.#take('desc') ? 'DESC' : this.#take('asc') ? 'ASC' : undefined;
    let nulls: OrderBy['nulls'];
    if (this.#take('nulls')) {
      if (this.#take('first')) nulls = 'FIRST';
      else {
        this.#expect('last');
        nulls = 'LAST';
      }
    }
    return { by, order, nulls };
  }

  #from(): From[] {
    const sources = [this.#source()];
    for (;;) {
      if (this.#take(',')) {
        sources.push(this.#source());
        continue;
      }
      const type = this.#joinType();
      if (!type) return sources;
      const source = this.#source();
      const join: Join = { type };
      if (type !== 'CROSS JOIN') {
        if (this.#take('on')) join.on = this.#expression();
        else {
          this.#expect('using');
          join.using = this.#columnNames() ?? this.#error('Expected JOIN column list');
        }
      }
      sources.push({ ...source, join });
    }
  }

  #source(): From {
    if (this.#take('(')) {
      const statement = this.#query();
      this.#expect(')');
      const alias = this.#alias() ?? this.#error('Expected an alias for the derived table');
      return { type: 'statement', statement, alias: alias.name, columnNames: this.#columnNames() };
    }
    const name = this.#qname();
    const alias = this.#alias()?.name;
    const columnNames = alias === undefined ? undefined : this.#columnNames();
    return { type: 'table', name: { ...name, alias, columnNames } };
  }

  #joinType(): JoinType | undefined {
    if (this.#take('join')) return 'INNER JOIN';
    for (const first of ['inner', 'cross', 'left', 'right', 'full'] as const) {
      if (!this.#take(first)) continue;
      if (first === 'left' || first === 'right' || first === 'full') this.#take('outer');
      this.#expect('join');
      return (first.toUpperCase() + ' JOIN') as JoinType;
    }
  }

  #infix(): { op: Infix; length: number } | undefined {
    const token = this.#peek();
    if (token.kind !== 'word' && token.kind !== 'symbol') return;
    if (this.#has('not') && ['between', 'in', 'like', 'ilike'].some((word) => this.#has(word, 1))) {
      return { op: ('NOT ' + this.#peek(1).text.toUpperCase()) as Infix, length: 2 };
    }
    const op = token.text === '<>' ? '!=' : token.text.toUpperCase();
    if (Object.hasOwn(precedence, op)) return { op: op as Infix, length: 1 };
  }

  #expression(minimum = 1): Expr {
    return this.#nested(() => {
      let left = this.#prefix();
      while (this.#take('::')) left = { type: 'cast', operand: left, to: this.#type() };
      for (;;) {
        const infix = this.#infix();
        if (!infix || precedence[infix.op] < minimum) return left;
        const { op, length } = infix;
        const higher = precedence[op] + 1;
        this.#position += length;
        if (op === 'IS') {
          const negated = this.#take('not') ? 'NOT ' : '';
          const test = ['null', 'true', 'false'].find((word) => this.#take(word));
          if (!test) this.#error('Expected NULL, TRUE, or FALSE after IS');
          left = { type: 'unary', op: ('IS ' + negated + test.toUpperCase()) as UnaryOp, operand: left };
        } else if (op === 'BETWEEN' || op === 'NOT BETWEEN') {
          const lo = this.#expression(higher);
          this.#expect('and');
          left = { type: 'ternary', op, value: left, lo, hi: this.#expression(higher) };
        } else {
          const right = op === 'IN' || op === 'NOT IN' ? this.#membership() : this.#expression(higher);
          left = { type: 'binary', op: op as BinaryOp, left, right };
        }
      }
    });
  }

  #membership(): Expr {
    this.#expect('(');
    const value = this.#startsQuery() ? this.#query() : { type: 'list' as const, expressions: this.#list(() => this.#expression()) };
    this.#expect(')');
    return value;
  }

  #prefix(): Expr {
    if (this.#take('(')) {
      const value = this.#startsQuery() ? this.#query() : this.#expression();
      this.#expect(')');
      return value;
    }
    const token = this.#peek();
    if (token.kind === 'number') {
      this.#position++;
      return { type: /^\d+$/.test(token.text) ? 'integer' : 'numeric', value: token.text };
    }
    if (token.kind === 'parameter') {
      this.#position++;
      return { type: 'parameter', name: token.text };
    }
    if (token.kind === 'string') {
      this.#position++;
      return { type: 'string', value: token.text };
    }
    if (this.#take('null')) return { type: 'null' };
    if (this.#take('true')) return { type: 'boolean', value: true };
    if (this.#take('false')) return { type: 'boolean', value: false };
    if (this.#take('*')) return { type: 'ref', name: '*' };
    if (this.#take('not')) return { type: 'unary', op: 'NOT', operand: this.#expression(3) };
    if (this.#take('+') || this.#take('-')) return { type: 'unary', op: token.text as '+' | '-', operand: this.#expression(9) };
    if (this.#take('case')) return this.#case();
    if (this.#take('cast')) {
      this.#expect('(');
      const operand = this.#expression();
      this.#expect('as');
      const to = this.#type();
      this.#expect(')');
      return { type: 'cast', operand, to };
    }
    if (this.#take('exists')) {
      this.#expect('(');
      const statement = this.#query();
      this.#expect(')');
      return { type: 'call', function: { name: 'exists' }, args: [statement] };
    }
    if (this.#has('extract') && this.#has('(', 1)) {
      this.#position += 2;
      const field = this.#name();
      this.#expect('from');
      const from = this.#expression();
      this.#expect(')');
      return { type: 'extract', field, from };
    }
    if (this.#has('substring') && this.#has('(', 1)) {
      this.#position += 2;
      return this.#substring();
    }
    if (this.#has('date') && this.#peek(1).kind === 'string') {
      this.#position += 2;
      return { type: 'cast', to: { name: 'date' }, operand: { type: 'string', value: this.#tokens[this.#position - 1].text } };
    }
    if (!this.#canName()) this.#error('Expected an expression');
    return this.#referenceOrCall();
  }

  #case(): Expr {
    const value = this.#has('when') ? undefined : this.#expression();
    const whens = [];
    do {
      this.#expect('when');
      const when = this.#expression();
      this.#expect('then');
      whens.push({ when, value: this.#expression() });
    } while (this.#has('when'));
    const otherwise = this.#take('else') ? this.#expression() : undefined;
    this.#expect('end');
    return { type: 'case', value, whens, else: otherwise };
  }

  #substring(): Expr {
    const value = this.#expression();
    let from: Expr | undefined;
    let length: Expr | undefined;
    if (this.#take(',')) {
      from = this.#expression();
      if (this.#take(',')) length = this.#expression();
    } else {
      if (this.#take('from')) from = this.#expression();
      if (this.#take('for')) length = this.#expression();
    }
    this.#expect(')');
    return { type: 'substring', value, from, for: length };
  }

  #referenceOrCall(): Expr {
    const first = this.#name();
    if (this.#take('(')) return this.#call(first);
    if (!this.#take('.')) return { type: 'ref', ...first };
    if (this.#take('*')) return { type: 'ref', table: first, name: '*' };
    const second = this.#name();
    if (this.#take('(')) return this.#call({ schema: first.name, ...second });
    if (!this.#take('.')) return { type: 'ref', table: first, ...second };
    const table = { schema: first.name, ...second };
    return { type: 'ref', table, name: this.#take('*') ? '*' : this.#name().name };
  }

  #call(name: QName): ExprCall {
    const distinct = this.#take('distinct') ? 'distinct' : undefined;
    if (!distinct) this.#take('all');
    const args = this.#has(')') ? [] : this.#list(() => this.#expression());
    this.#expect(')');
    let filter: Expr | undefined;
    if (this.#take('filter')) {
      this.#expect('(');
      this.#expect('where');
      filter = this.#expression();
      this.#expect(')');
    }
    return { type: 'call', function: name, args, distinct, filter };
  }

  #type(): DataType {
    let { name } = this.#name();
    if (name === 'double' && this.#take('precision')) name = 'double precision';
    if (name === 'character' && this.#take('varying')) name = 'varchar';
    if (!this.#take('(')) return { name };
    const modifiers = this.#list(() => {
      const token = this.#peek();
      if (token.kind !== 'number' || !/^\d+$/.test(token.text)) this.#error('Expected an integer type modifier');
      const n = Number(token.text);
      if (!Number.isSafeInteger(n)) this.#error('Type modifier is outside the supported range');
      this.#position++;
      return n;
    });
    this.#expect(')');
    return { name, modifiers };
  }
}

export function parseSql(sql: string): Statement {
  return new Parser(sql).parse();
}
