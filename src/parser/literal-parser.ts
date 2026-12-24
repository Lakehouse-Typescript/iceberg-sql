import type {
  CreateTableStatement,
  DataType,
  Expr,
  ExprCall,
  OrderBy,
  QName,
  WindowBound,
  WindowSpecification,
} from './ast.ts';
import { invalidArgument, SqlSyntaxError } from '../shared/errors.ts';
import {
  intervalText,
  intervalType,
  intervalUnit,
  multiUnitInterval,
  qualifiedInterval,
} from '../values/interval.ts';
import type {
  IntervalPart,
  SqlStandardInterval,
  SqlIntervalType,
} from '../values/interval.ts';
import { ExpressionParser } from './expression-parser.ts';
import { expressionPrecedence } from './expression-precedence.ts';
import { identifierKey } from './identifiers.ts';
import { qualified } from './token-parser.ts';

export abstract class LiteralParser extends ExpressionParser {
  protected rangeArguments(): bigint[] {
    this.position += 2;
    const rangeArgs = this.list(() => {
      const negative = this.take('-');
      if (!negative) {
        this.take('+');
      }
      const token = this.peek();
      if (token.kind !== 'number' || !/^\d{1,19}$/.test(token.text)) {
        this.error('RANGE requires signed 64-bit integer literals');
      }
      this.position++;
      const value = BigInt(token.text) * (negative ? -1n : 1n);
      if (BigInt.asIntN(64, value) !== value) {
        this.error('RANGE argument exceeds signed 64-bit bounds');
      }
      return value;
    });
    if (rangeArgs.length > 3 || rangeArgs[2] === 0n) {
      this.error('Expected RANGE(end) or RANGE(start, end[, nonzero step])');
    }
    this.expect(')');
    return rangeArgs;
  }

  #intervalValue(offset: number): boolean {
    const { kind } = this.peek(offset);
    return kind === 'number' || kind === 'string';
  }

  protected startsInterval(): boolean {
    const offset = this.has('+', 1) || this.has('-', 1) ? 2 : 1;
    const value = this.peek(offset);
    const unit = this.peek(offset + 1);
    return (
      value.kind === 'string' ||
      (value.kind === 'number' &&
        unit.kind === 'word' &&
        intervalUnit(unit.text) !== undefined)
    );
  }

  #intervalQualifier(start: string): SqlIntervalType {
    start = identifierKey(start);
    if (!this.take('to')) {
      return intervalType(start);
    }
    const end = identifierKey(this.name().name);
    if (start === end) {
      throw invalidArgument(
        'An interval range requires different start and end fields',
      );
    }
    return intervalType(start, end);
  }

  protected interval(): Expr {
    const offset = this.peek().offset;
    const parts: IntervalPart[] = [];
    let value: SqlStandardInterval | undefined;
    try {
      for (;;) {
        const negative = this.take('-');
        if (!negative) {
          this.take('+');
        }
        const sign = negative ? -1n : 1n;
        const token = this.peek();
        this.position++;
        const unitToken = this.peek();
        const unit =
          unitToken.kind === 'word' ? intervalUnit(unitToken.text) : undefined;
        if (!unit) {
          value = intervalText(token.text, sign);
          break;
        }
        this.position++;
        if (!parts.length && this.has('to')) {
          if (token.kind !== 'string') {
            throw invalidArgument('Expected a quoted interval range');
          }
          value = qualifiedInterval(
            token.text,
            this.#intervalQualifier(unit),
            sign,
          );
          break;
        }
        parts.push({ value: token.text, sign, unit });
        const ahead = this.has('+') || this.has('-') ? 1 : 0;
        const nextUnit = this.peek(ahead + 1);
        if (
          !this.#intervalValue(ahead) ||
          nextUnit.kind !== 'word' ||
          !intervalUnit(nextUnit.text)
        ) {
          break;
        }
      }
      value ??= multiUnitInterval(parts);
    } catch (error) {
      if (!(error instanceof Error) || error instanceof SqlSyntaxError) {
        throw error;
      }
      throw new SqlSyntaxError(
        this.sql, offset, error.message, Math.max(offset, this.peek(-1).end),
      );
    }
    return {
      type: 'interval',
      intervalType: value.type,
      value: String(value.value),
    };
  }

  protected case(): Expr {
    const value = this.has('when') ? undefined : this.expression();
    const whens: { when: Expr; value: Expr }[] = [];
    do {
      this.expect('when');
      const when = this.expression();
      this.expect('then');
      whens.push({ when, value: this.expression() });
    } while (this.has('when'));
    const otherwise = this.take('else') ? this.expression() : undefined;
    this.expect('end');
    return { type: 'case', value, whens, else: otherwise };
  }

  protected substring(): Expr {
    const value = this.expression();
    let from: Expr | undefined;
    let length: Expr | undefined;
    if (this.take(',')) {
      from = this.expression();
      if (this.take(',')) {
        length = this.expression();
      }
    } else {
      if (this.take('from')) {
        from = this.expression();
      }
      if (this.take('for')) {
        length = this.expression();
      }
    }
    this.expect(')');
    return { type: 'substring', value, from, for: length };
  }

  protected trim(): ExprCall {
    const direction =
      !this.has(')', 1) && !this.has(',', 1)
        ? ['both', 'leading', 'trailing'].find((word) => this.take(word))
        : undefined;
    const prefix = this.has('from') ? undefined : this.expression();
    let args: Expr[];
    if (this.take('from')) {
      args = [this.expression(), ...(prefix ? [prefix] : [])];
    } else {
      if (!prefix || direction) {
        this.error('Expected FROM in TRIM');
      }
      args = [prefix, ...(this.take(',') ? [this.expression()] : [])];
    }
    this.expect(')');
    let name = 'trim';
    if (direction === 'leading') {
      name = 'ltrim';
    } else if (direction === 'trailing') {
      name = 'rtrim';
    }
    return { type: 'call', function: { name }, args };
  }

  protected referenceOrCall(): Expr {
    let name = this.name().name;
    const parts = [name];
    while (this.take('.')) {
      if (this.take('*')) {
        return { type: 'ref', table: qualified(parts), name: '*' };
      }
      name = this.name().name;
      parts.push(name);
    }
    const functionName = qualified(parts.map(identifierKey));
    if (identifierKey(name) === 'array' && this.take('[')) {
      const args = this.has(']') ? [] : this.list(() => this.expression());
      this.expect(']');
      return { type: 'call', function: functionName, args };
    }
    if (this.take('(')) {
      return this.#call(functionName);
    }
    return {
      type: 'ref',
      name,
      ...(parts.length > 1 && { table: qualified(parts.slice(0, -1)) }),
    };
  }

  #call(name: QName): ExprCall {
    const distinct = this.take('distinct') ? 'distinct' : undefined;
    if (!distinct) {
      this.take('all');
    }
    let args: Expr[];
    if (name.name === 'position' && !this.has(')')) {
      const first = this.expression(expressionPrecedence.predicate + 1);
      if (this.take('in')) {
        args = [first, this.expression()];
      } else {
        args = [first];
        if (this.take(',')) {
          args.push(this.expression());
          while (this.take(',')) {
            args.push(this.expression());
          }
        }
      }
    } else {
      args = this.has(')') ? [] : this.list(() => this.expression());
    }
    this.expect(')');
    let withinGroup: OrderBy[] | undefined;
    if (this.take('within')) {
      if (!['listagg', 'string_agg', 'percentile_cont', 'percentile_disc']
        .includes(name.name)) {
        this.error('WITHIN GROUP requires an ordered-set aggregate');
      }
      this.expect('group');
      this.expect('(');
      this.expect('order');
      this.expect('by');
      withinGroup = this.list(() => this.orderBy());
      this.expect(')');
    }
    let filter: Expr | undefined;
    if (this.take('filter')) {
      this.expect('(');
      this.expect('where');
      filter = this.expression();
      this.expect(')');
    }
    let ignoreNulls: boolean | undefined;
    if (this.has('nulls', 1) && (this.has('ignore') || this.has('respect'))) {
      ignoreNulls = this.has('ignore');
      this.position += 2;
    }
    if (!this.take('over')) {
      return {
        type: 'call',
        function: name,
        args,
        distinct,
        withinGroup,
        filter,
        ignoreNulls,
      };
    }
    const over = this.has('(') ? this.window() : { base: this.name().name };
    return {
      type: 'call',
      function: name,
      args,
      distinct,
      withinGroup,
      filter,
      over,
      ignoreNulls,
    };
  }

  protected window(): WindowSpecification {
    this.expect('(');
    const base =
      this.canName() &&
      !this.has('partition') &&
      !this.has('rows') &&
      !this.has('range')
        ? this.name().name
        : undefined;
    let partitionBy: Expr[] | undefined;
    if (this.take('partition')) {
      this.expect('by');
      partitionBy = this.list(() => this.expression());
    }
    let orderBy: OrderBy[] | undefined;
    if (this.take('order')) {
      this.expect('by');
      orderBy = this.list(() => this.orderBy());
    }
    let frame: WindowSpecification['frame'];
    let unit: 'rows' | 'range' | undefined;
    if (this.take('rows')) {
      unit = 'rows';
    } else if (this.take('range')) {
      unit = 'range';
    }
    if (unit) {
      const between = this.take('between');
      const start = this.#windowBound();
      if (between) {
        this.expect('and');
      }
      frame = {
        unit,
        start,
        end: between ? this.#windowBound() : { type: 'current' },
      };
    }
    this.expect(')');
    return { base, partitionBy, orderBy, frame };
  }

  #windowBound(): WindowBound {
    if (this.take('current')) {
      this.expect('row');
      return { type: 'current' };
    }
    if (this.take('unbounded')) {
      if (this.take('preceding')) {
        return { type: 'unbounded-preceding' };
      }
      this.expect('following');
      return { type: 'unbounded-following' };
    }
    const offset = this.expression(expressionPrecedence.windowBound);
    if (this.take('preceding')) {
      return { type: 'preceding', offset };
    }
    this.expect('following');
    return { type: 'following', offset };
  }

  protected type(): DataType {
    let name = identifierKey(this.name().name);
    if (name === 'interval') {
      try {
        return { name: this.#intervalQualifier(this.name().name) };
      } catch (error) {
        if (!(error instanceof Error) || error instanceof SqlSyntaxError) {
          throw error;
        }
        this.error(error.message);
      }
    }
    if (['struct', 'array', 'list', 'map'].includes(name) && this.take('<')) {
      return this.nested(() => {
        let type: DataType;
        if (name === 'struct') {
          type = {
            name,
            fields: this.list(() => this.columnDefinition(true)),
          };
        } else if (name === 'map') {
          const key = this.type();
          this.expect(',');
          type = { name, entries: [key, this.type()] };
        } else {
          type = { name, element: this.type() };
        }
        this.expect('>');
        return type;
      });
    }
    if (name === 'double' && this.take('precision')) {
      name = 'double precision';
    }
    if (name === 'character' && this.take('varying')) {
      name = 'varchar';
    }
    if (!this.take('(')) {
      return { name: this.timestampType(name) };
    }
    const modifiers = this.list(() => {
      const token = this.peek();
      if (token.kind !== 'number' || !/^\d+$/.test(token.text)) {
        this.error('Expected an integer type modifier');
      }
      const modifier = Number(token.text);
      if (!Number.isSafeInteger(modifier)) {
        this.error('Type modifier is outside the supported range');
      }
      this.position++;
      return modifier;
    });
    this.expect(')');
    return { name: this.timestampType(name), modifiers };
  }

  protected timestampType(name: string): string {
    name = identifierKey(name);
    if (name === 'timestamp_ntz') {
      return 'timestamp';
    }
    if (name === 'timestamp_ltz') {
      return 'timestamptz';
    }
    if (name !== 'timestamp') {
      return name;
    }
    const withZone = this.take('with');
    const withoutZone = !withZone && this.take('without');
    if (withZone || withoutZone) {
      this.expect('time');
      this.expect('zone');
    }
    if (withZone) {
      return 'timestamptz';
    }
    if (withoutZone) {
      return 'timestamp';
    }
    return name;
  }

  protected abstract orderBy(): OrderBy;

  protected abstract columnDefinition(
    struct?: boolean,
  ): CreateTableStatement['columns'][number];
}
