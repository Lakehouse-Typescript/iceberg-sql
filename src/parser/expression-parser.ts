import type {
  DataType,
  Expr,
  ExprCall,
  SelectStatement,
  UnaryOp,
} from './ast.ts';
import type { Token } from './tokenize.ts';
import { TokenParser } from './token-parser.ts';
import { expressionPrecedence } from './expression-precedence.ts';
import { maximumSqlExpressionChainLength } from './parser-limits.ts';

const precedence = {
  OR: expressionPrecedence.or,
  AND: expressionPrecedence.and,
  IS: expressionPrecedence.is,
  '=': expressionPrecedence.comparison,
  '!=': expressionPrecedence.comparison,
  '<': expressionPrecedence.comparison,
  '<=': expressionPrecedence.comparison,
  '>': expressionPrecedence.comparison,
  '>=': expressionPrecedence.comparison,
  '<=>': expressionPrecedence.comparison,
  BETWEEN: expressionPrecedence.predicate,
  'NOT BETWEEN': expressionPrecedence.predicate,
  IN: expressionPrecedence.predicate,
  'NOT IN': expressionPrecedence.predicate,
  LIKE: expressionPrecedence.predicate,
  'NOT LIKE': expressionPrecedence.predicate,
  ILIKE: expressionPrecedence.predicate,
  'NOT ILIKE': expressionPrecedence.predicate,
  RLIKE: expressionPrecedence.predicate,
  '||': expressionPrecedence.additive,
  '+': expressionPrecedence.additive,
  '-': expressionPrecedence.additive,
  '*': expressionPrecedence.multiplicative,
  '/': expressionPrecedence.multiplicative,
  DIV: expressionPrecedence.multiplicative,
  '%': expressionPrecedence.multiplicative,
};
type Infix = keyof typeof precedence;

function isInfix(value: string): value is Infix {
  return Object.hasOwn(precedence, value);
}

const affirmativeTests = {
  null: 'IS NULL',
  true: 'IS TRUE',
  false: 'IS FALSE',
} satisfies Record<string, UnaryOp>;
const negativeTests = {
  null: 'IS NOT NULL',
  true: 'IS NOT TRUE',
  false: 'IS NOT FALSE',
} satisfies Record<string, UnaryOp>;
const truthTests: readonly (keyof typeof affirmativeTests)[] = [
  'null',
  'true',
  'false',
];

function caseExpressionChildren(
  expression: Extract<Expr, { type: 'case' }>,
): readonly Expr[] {
  return [
    ...(expression.value ? [expression.value] : []),
    ...expression.whens.flatMap(({ when, value }) => [when, value]),
    ...(expression.else ? [expression.else] : []),
  ];
}

function callExpressionChildren(expression: ExprCall): readonly Expr[] {
  const frame = expression.over?.frame;
  return [
    ...expression.args,
    ...(expression.filter ? [expression.filter] : []),
    ...(expression.over?.partitionBy ?? []),
    ...(expression.over?.orderBy ?? []).map(({ by }) => by),
    ...(frame?.start && 'offset' in frame.start
      ? [frame.start.offset]
      : []),
    ...(frame?.end && 'offset' in frame.end
      ? [frame.end.offset]
      : []),
  ];
}

function expressionChildren(expression: Expr): readonly Expr[] {
  switch (expression.type) {
    case 'binary':
      return [expression.left, expression.right];
    case 'subscript':
      return [expression.value, expression.index];
    case 'field':
      return [expression.value];
    case 'unary':
    case 'cast':
      return [expression.operand];
    case 'ternary':
      return [expression.value, expression.lo, expression.hi];
    case 'list':
      return expression.expressions;
    case 'case':
      return caseExpressionChildren(expression);
    case 'extract':
      return [expression.from];
    case 'substring':
      return [
        expression.value,
        ...(expression.from ? [expression.from] : []),
        ...(expression.for ? [expression.for] : []),
      ];
    case 'call':
      return callExpressionChildren(expression);
    default:
      return [];
  }
}

export abstract class ExpressionParser extends TokenParser {
  #expressionDepths = new WeakMap<Expr, number>();

  #expressionDepth(expression: Expr): number {
    const known = this.#expressionDepths.get(expression);
    if (known !== undefined) {
      return known;
    }
    const pending: { expression: Expr; visited: boolean }[] = [
      { expression, visited: false },
    ];
    while (pending.length) {
      const current = pending.pop();
      if (!current || this.#expressionDepths.has(current.expression)) {
        continue;
      }
      const children = expressionChildren(current.expression);
      if (!current.visited) {
        pending.push({ expression: current.expression, visited: true });
        for (const child of children) {
          if (!this.#expressionDepths.has(child)) {
            pending.push({ expression: child, visited: false });
          }
        }
        continue;
      }
      const depth = children.reduce(
        (maximum, child) => Math.max(
          maximum,
          this.#expressionDepths.get(child) ?? 0,
        ),
        0,
      );
      this.#expressionDepths.set(
        current.expression,
        children.length ? depth + 1 : 0,
      );
    }
    return this.#expressionDepths.get(expression) ?? 0;
  }

  #checkExpressionDepth(expression: Expr): Expr {
    if (this.#expressionDepth(expression) > maximumSqlExpressionChainLength) {
      this.error(
        `SQL expression exceeds ${maximumSqlExpressionChainLength} ` +
          'operators or wrappers',
      );
    }
    return expression;
  }

  #infix(): { op: Infix; length: number } | undefined {
    const token = this.peek();
    if (token.kind !== 'word' && token.kind !== 'symbol') {
      return;
    }
    if (
      this.has('not') &&
      ['between', 'in', 'like', 'ilike'].some((word) => this.has(word, 1))
    ) {
      const op = 'NOT ' + this.peek(1).text.toUpperCase();
      if (isInfix(op)) {
        return { op, length: 2 };
      }
    }
    const op = token.text === '<>' ? '!=' : token.text.toUpperCase();
    if (isInfix(op)) {
      return { op, length: 1 };
    }
  }

  protected expression(
    minimum = expressionPrecedence.lowest,
  ): Expr {
    return this.nested(() => {
      let left = this.#checkExpressionDepth(this.#prefix());
      for (;;) {
        if (this.take('::')) {
          left = this.#checkExpressionDepth({
            type: 'cast', operand: left, to: this.type(),
          });
        } else if (this.take('[')) {
          left = this.#checkExpressionDepth({
            type: 'subscript',
            value: left,
            index: this.expression(),
          });
          this.expect(']');
        } else if (this.take('.')) {
          left = this.#checkExpressionDepth({
            type: 'field', value: left, name: this.name().name,
          });
        } else {
          break;
        }
      }
      for (;;) {
        const infix = this.#infix();
        if (!infix || precedence[infix.op] < minimum) {
          return left;
        }
        const { op, length } = infix;
        const higher = precedence[op] + 1;
        this.position += length;
        if (op === 'IS') {
          const negated = this.take('not');
          if (this.take('distinct')) {
            this.expect('from');
            left = this.#checkExpressionDepth({
              type: 'binary',
              op: negated ? 'IS NOT DISTINCT FROM' : 'IS DISTINCT FROM',
              left,
              right: this.expression(higher),
            });
          } else {
            const test = truthTests.find((word) => this.take(word));
            if (!test) {
              this.error(
                'Expected NULL, TRUE, FALSE, or DISTINCT FROM after IS',
              );
            }
            left = this.#checkExpressionDepth({
              type: 'unary',
              op: (negated ? negativeTests : affirmativeTests)[test],
              operand: left,
            });
          }
        } else if (op === 'BETWEEN' || op === 'NOT BETWEEN') {
          const lo = this.expression(higher);
          this.expect('and');
          left = this.#checkExpressionDepth({
            type: 'ternary',
            op,
            value: left,
            lo,
            hi: this.expression(higher),
          });
        } else {
          const right =
            op === 'IN' || op === 'NOT IN'
              ? this.#membership()
              : this.expression(higher);
          let escape: string | undefined;
          if (op.endsWith('LIKE') && this.take('escape')) {
            escape = this.string();
            if (escape.length !== 1) {
              this.error('LIKE ESCAPE requires a single character');
            }
          }
          left = this.#checkExpressionDepth({
            type: 'binary',
            op: op === '<=>' ? 'IS NOT DISTINCT FROM' : op,
            left,
            right,
            ...(escape !== undefined && { escape }),
          });
        }
      }
    });
  }

  #membership(): Expr {
    this.expect('(');
    const value: Expr = this.startsQuery()
      ? this.query()
      : {
          type: 'list',
          expressions: this.list(() => this.expression()),
        };
    this.expect(')');
    return value;
  }

  #prefix(): Expr {
    if (this.take('(')) {
      const value = this.startsQuery() ? this.query() : this.expression();
      this.expect(')');
      return value;
    }
    const token = this.peek();
    if (token.kind === 'number') {
      this.position++;
      return numericLiteral(token.text);
    }
    if (token.kind === 'parameter') {
      this.position++;
      return { type: 'parameter', name: token.text };
    }
    if (token.kind === 'string') {
      return { type: 'string', value: this.string() };
    }
    if (this.take('null')) {
      return { type: 'null' };
    }
    if (this.take('true')) {
      return { type: 'boolean', value: true };
    }
    if (this.take('false')) {
      return { type: 'boolean', value: false };
    }
    if (this.take('*')) {
      return { type: 'ref', name: '*' };
    }
    if (this.take('not')) {
      return {
        type: 'unary',
        op: 'NOT',
        operand: this.expression(expressionPrecedence.not),
      };
    }
    if (
      token.kind === 'symbol' &&
      (token.text === '+' || token.text === '-')
    ) {
      this.position++;
      const operandToken = this.peek();
      const operand = this.expression(expressionPrecedence.unary);
      if (
        operandToken.kind === 'number' &&
        (operand.type === 'integer' || 'float' in operand)
      ) {
        return { ...operand, value: token.text + operand.value };
      }
      return { type: 'unary', op: token.text, operand };
    }
    const keyword = this.#keywordExpression();
    if (keyword) {
      return keyword;
    }
    const literal = this.#typedLiteral(token);
    if (literal) {
      return literal;
    }
    if (!this.canName()) {
      this.error('Expected an expression');
    }
    return this.referenceOrCall();
  }

  #keywordExpression(): Expr | undefined {
    if (this.has('current_date') && !this.has('.', 1)) {
      this.position++;
      const value = this.currentDate();
      if (!this.take('(')) {
        return { type: 'ref', name: 'current_date', dateFallback: value };
      }
      this.expect(')');
      return {
        type: 'cast',
        operand: { type: 'string', value },
        to: { name: 'date' },
      };
    }
    if (this.take('case')) {
      return this.case();
    }
    const tryCast = this.has('try_cast') && this.has('(', 1);
    if (this.take('cast') || (tryCast && this.take('try_cast'))) {
      this.expect('(');
      const operand = this.expression();
      this.expect('as');
      const to = this.type();
      this.expect(')');
      return {
        type: 'cast', operand, to, ...(tryCast && { onError: 'null' }),
      };
    }
    if (this.take('exists')) {
      this.expect('(');
      const statement = this.query();
      this.expect(')');
      return {
        type: 'call',
        function: { name: 'exists' },
        args: [statement],
      };
    }
    if (this.has('extract') && this.has('(', 1)) {
      this.position += 2;
      const field = { name: this.name().name.toLowerCase() };
      this.expect('from');
      const from = this.expression();
      this.expect(')');
      return { type: 'extract', field, from };
    }
    if (this.has('substring') && this.has('(', 1)) {
      this.position += 2;
      return this.substring();
    }
    if (this.has('trim') && this.has('(', 1)) {
      this.position += 2;
      return this.trim();
    }
  }

  #typedLiteral(token: Token): Expr | undefined {
    if (this.has('date') && this.peek(1).kind === 'string') {
      const { text: value } = this.peek(1);
      this.position += 2;
      return {
        type: 'cast',
        to: { name: 'date' },
        operand: {
          type: 'string',
          value,
        },
      };
    }
    if (this.has('interval') && this.startsInterval()) {
      this.position++;
      return this.interval();
    }
    if (
      ['timestamp', 'timestamptz', 'timestamp_ntz', 'timestamp_ltz'].includes(
        token.text,
      ) &&
      token.kind === 'word'
    ) {
      const explicitZone =
        token.text === 'timestamp' &&
        (this.has('with', 1) || this.has('without', 1)) &&
        this.has('time', 2) &&
        this.has('zone', 3) &&
        this.peek(4).kind === 'string';
      if (explicitZone || this.peek(1).kind === 'string') {
        const type = this.name().name.toLowerCase();
        const explicitTypeZone =
          type === 'timestamp' &&
          (this.has('with') || this.has('without'));
        const target = this.timestampType(type);
        const { text: value } = this.peek();
        const zonedLiteral =
          type === 'timestamp' &&
          !explicitTypeZone &&
          /(?:[zZ]|[+-]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/u.test(value);
        const to = {
          name: zonedLiteral ? 'timestamptz' : target,
        };
        this.position++;
        return { type: 'cast', to, operand: { type: 'string', value } };
      }
    }
  }

  protected abstract query(): SelectStatement;

  protected abstract type(): DataType;

  protected abstract startsQuery(): boolean;

  protected abstract case(): Expr;

  protected abstract substring(): Expr;

  protected abstract trim(): ExprCall;

  protected abstract startsInterval(): boolean;

  protected abstract interval(): Expr;

  protected abstract timestampType(name: string): string;

  protected abstract referenceOrCall(): Expr;
}

function numericLiteral(text: string): Expr {
  const value = text.toLowerCase();
  if (value.endsWith('bd')) {
    return { type: 'numeric', value: value.slice(0, -2) };
  }
  if (value.endsWith('l')) {
    return { type: 'integer', value: value.slice(0, -1), bigint: true };
  }
  if (value.endsWith('f')) {
    return { type: 'double', value: value.slice(0, -1), float: true };
  }
  if (value.includes('e') || value.endsWith('d')) {
    return { type: 'double', value: value.replace(/d$/, '') };
  }
  return { type: value.includes('.') ? 'numeric' : 'integer', value };
}
