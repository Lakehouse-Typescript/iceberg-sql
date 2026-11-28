import type { Expr, ExprCall } from 'pgsql-ast-parser';
import type { Evaluate, ExpressionContext } from './expression.ts';
import { compileExpression, expressionChildren, expressionType, isAggregate } from './expression.ts';
import { arithmetic, compare, keyPart, rowKey, sqlNumber } from './values.ts';
import type { SqlRow, SqlValue } from './values.ts';

interface AggregateSpec {
  readonly name: string;
  readonly argument: Evaluate;
  readonly filter?: Evaluate;
  readonly distinct: boolean;
  readonly integerSum: boolean;
}

interface Accumulator {
  count: bigint;
  value: SqlValue;
  seen?: Set<string>;
}

interface Group {
  readonly row: SqlRow;
  readonly accumulators: Accumulator[];
}

export function collectAggregates(expressions: readonly Expr[]): ExprCall[] {
  const result: ExprCall[] = [];
  function visit(expression: Expr): void {
    if (isAggregate(expression)) result.push(expression);
    else expressionChildren(expression).forEach(visit);
  }
  expressions.forEach(visit);
  return result;
}

function specification(call: ExprCall, context: ExpressionContext): AggregateSpec {
  const name = call.function.name;
  if (call.args.length !== 1 || call.over || call.orderBy || call.withinGroup) {
    throw new Error(`Unsupported aggregate form: ${name}`);
  }
  const [argument] = call.args;
  const star = argument.type === 'ref' && argument.name === '*';
  if (star && (name !== 'count' || call.distinct)) throw new Error(`Invalid ${name}(*)`);
  return {
    name,
    argument: star ? () => 1 : compileExpression(argument, context),
    filter: call.filter ? compileExpression(call.filter, context) : undefined,
    distinct: call.distinct === 'distinct',
    integerSum: name === 'sum' && expressionType(call, context.columns) === 'bigint',
  };
}

function add(spec: AggregateSpec, accumulator: Accumulator, row: SqlRow): void {
  if (spec.filter && spec.filter(row) !== true) return;
  const value = spec.argument(row);
  if (value === null) return;
  if (accumulator.seen) {
    const key = keyPart(value);
    if (accumulator.seen.has(key)) return;
    accumulator.seen.add(key);
  }
  if (spec.name === 'count' || spec.name === 'avg') accumulator.count++;
  if (spec.name === 'count') return;
  const previous = accumulator.value;
  switch (spec.name) {
    case 'sum':
    case 'avg': accumulator.value = previous === null ? value : arithmetic('+', previous, value); break;
    case 'min': if (previous === null || compare(value, previous) < 0) accumulator.value = value; break;
    case 'max': if (previous === null || compare(value, previous) > 0) accumulator.value = value; break;
  }
}

function finish(spec: AggregateSpec, state: Accumulator): SqlValue {
  if (spec.name === 'count') return state.count;
  if (spec.name === 'avg') return state.count ? sqlNumber(state.value) / Number(state.count) : null;
  if (spec.integerSum && typeof state.value === 'number') return BigInt(state.value);
  return state.value;
}

export function prepareAggregation(grouping: readonly Expr[], calls: readonly ExprCall[], context: ExpressionContext) {
  const keys = grouping.map((expr) => compileExpression(expr, context));
  const computed = new Map(context.computed);
  const signatures = new Map<string, number>();
  const specs: AggregateSpec[] = [];
  for (const call of calls) {
    const signature = JSON.stringify(call);
    let index = signatures.get(signature);
    if (index === undefined) {
      index = specs.length;
      signatures.set(signature, index);
      specs.push(specification(call, context));
    }
    const slot = context.columns.length + index;
    computed.set(call, (row) => row[slot]);
  }
  const initial = (row: SqlRow): Group => ({
    row,
    accumulators: specs.map((spec) => ({ count: 0n, value: null, seen: spec.distinct ? new Set() : undefined })),
  });
  return {
    context: { ...context, computed },
    async *execute(input: AsyncIterable<SqlRow>): AsyncGenerator<SqlRow> {
      const groups = new Map<string, Group>();
      if (!keys.length) groups.set('', initial(context.columns.map(() => null)));
      for await (const row of input) {
        const key = keys.length === 0 ? '' : keys.length === 1 ? keyPart(keys[0](row)) : rowKey(keys.map((evaluate) => evaluate(row)));
        let group = groups.get(key);
        if (!group) {
          group = initial(row);
          groups.set(key, group);
        }
        for (let i = 0; i < specs.length; i++) add(specs[i], group.accumulators[i], row);
      }
      for (const group of groups.values()) {
        yield [...group.row, ...specs.map((spec, i) => finish(spec, group.accumulators[i]))];
      }
    },
  };
}
