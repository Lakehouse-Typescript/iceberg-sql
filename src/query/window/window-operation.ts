import { invalidArgument, SqlError } from '../../shared/errors.ts';
import {
  prepareFrameAggregate,
} from '../aggregate/aggregate.ts';
import { specification } from '../aggregate/aggregate-specification.ts';
import {
  compileExpression,
  expressionType,
} from '../../expression/expression.ts';
import { aggregateName } from '../aggregate/aggregate-functions.ts';
import type { ExpressionContext } from '../../expression/expression.ts';
import type { ExprCall, WindowSpecification } from '../../parser/ast.ts';
import { promoteValue } from '../../values/values.ts';
import type { SqlRow, SqlValue } from '../../values/values.ts';
import { integer, search } from './window-frame.ts';
import { requireValue } from '../../shared/require-value.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import {
  cooperativeYield,
  cooperativeYieldDue,
} from '../../runtime/cooperative.ts';
import {
  prepareSubqueriesInExpression,
} from '../subquery/subquery-evaluate.ts';

export type WindowCall = ExprCall & { over: WindowSpecification };

export type FrameBounds = (
  position: number,
  peers: readonly [number, number],
) => readonly [number, number];

type PartitionReader = (
  position: number,
  peers: readonly [number, number],
  denseRank: number,
) => SqlValue | Promise<SqlValue>;

export type WindowOperation = (
  rows: readonly SqlRow[],
  frame: FrameBounds,
  signal?: AbortSignal,
  memory?: MemoryReservation,
) => PartitionReader | Promise<PartitionReader>;

function validateArity(
  call: WindowCall,
  minimum: number,
  maximum = minimum,
): void {
  if (call.args.length < minimum || call.args.length > maximum) {
    throw invalidArgument(
      `Invalid arguments for ${call.function.name.toUpperCase()}`,
    );
  }
}

function ranking(name: string): WindowOperation {
  return (rows) =>
    (position, [first, end], dense) => {
      switch (name) {
        case 'row_number':
          return position + 1;
        case 'rank':
          return first + 1;
        case 'dense_rank':
          return dense;
        case 'percent_rank':
          return rows.length < 2 ? 0 : first / (rows.length - 1);
        default:
          return end / rows.length;
      }
    };
}

function ntile(groups: number): WindowOperation {
  return (rows) => {
    const size = Math.floor(rows.length / groups);
    const larger = rows.length % groups;
    const boundary = larger * (size + 1);
    return (position) => position < boundary
      ? Math.floor(position / (size + 1)) + 1
      : larger + Math.floor((position - boundary) / size) + 1;
  };
}

function firstNonNull(
  sorted: readonly number[],
  boundary: number,
  inclusive: boolean,
): number {
  return search(sorted.length, (index) => {
    const value = requireValue(sorted[index], 'Missing window value index');
    return inclusive ? value <= boundary : value < boundary;
  });
}

function navigation(
  call: WindowCall,
  context: ExpressionContext,
  name: 'lead' | 'lag',
): WindowOperation {
  validateArity(call, 1, 3);
  const [operand, distance, missing] = call.args;
  const input = compileExpression(
    requireValue(operand, 'Missing window navigation operand'),
    context,
  );
  const offset = distance ? compileExpression(distance, context) : () => 1;
  const fallback = missing ? compileExpression(missing, context) : () => null;
  const type = expressionType(call, context);
  const fallbackValue = async (row: SqlRow) => {
    if (missing) {
      await prepareSubqueriesInExpression(missing, row, context);
    }
    return promoteValue(fallback(row), type);
  };
  return async (rows, _frame, signal, memory) => {
    const operandExpression = requireValue(
      operand,
      'Missing window navigation operand',
    );
    if (
      !call.ignoreNulls &&
      operandExpression.type === 'ref' &&
      !context.computed?.has(operandExpression)
    ) {
      return async (position) => {
        const row = requireValue(rows[position], 'Missing window row');
        const steps =
          integer(offset(row), name, -Number.MAX_SAFE_INTEGER) *
          (name === 'lag' ? -1 : 1);
        if (!steps) {
          return promoteValue(input(row), type);
        }
        const index = position + steps;
        const target = rows[index];
        return target
          ? promoteValue(input(target), type)
          : await fallbackValue(row);
      };
    }
    const values = await readValues(
      rows,
      input,
      type,
      signal,
      memory,
      (row) => prepareSubqueriesInExpression(operandExpression, row, context),
    );
    const valid = call.ignoreNulls
      ? await nonNullPositions(values, signal, memory)
      : undefined;
    return async (position) => {
      const row = requireValue(rows[position], 'Missing window row');
      const steps =
        integer(offset(row), name, -Number.MAX_SAFE_INTEGER) *
        (name === 'lag' ? -1 : 1);
      if (!steps) {
        return requireValue(values[position], 'Missing current window value');
      }
      let index: number | undefined = position + steps;
      if (valid) {
        const signed = steps > 0;
        const base = firstNonNull(valid, position, signed);
        index = valid[base + steps - Number(signed)];
      }
      return index !== undefined && index >= 0 && index < values.length
        ? requireValue(values[index], 'Missing window navigation value')
        : await fallbackValue(row);
    };
  };
}

async function readValues(
  rows: readonly SqlRow[],
  evaluate: ReturnType<typeof compileExpression>,
  type: ReturnType<typeof expressionType>,
  signal?: AbortSignal,
  memory?: MemoryReservation,
  prepare?: (row: SqlRow) => Promise<void>,
): Promise<SqlValue[]> {
  const values: SqlValue[] = [];
  for (let index = 0; index < rows.length; index++) {
    if (cooperativeYieldDue(signal, index + 1)) {
      await cooperativeYield(signal);
    }
    const row = requireValue(rows[index], 'Missing window row');
    if (prepare) {
      await prepare(row);
    }
    const value = promoteValue(evaluate(row), type);
    memory?.value(value, memoryEstimateBytes.valueSlot);
    values.push(value);
  }
  return values;
}

async function nonNullPositions(
  values: readonly SqlValue[],
  signal?: AbortSignal,
  memory?: MemoryReservation,
): Promise<number[]> {
  const positions: number[] = [];
  for (const [index, value] of values.entries()) {
    if (cooperativeYieldDue(signal, index + 1)) {
      await cooperativeYield(signal);
    }
    if (value !== null) {
      memory?.adjust(memoryEstimateBytes.valueSlot);
      positions.push(index);
    }
  }
  return positions;
}

function positiveOffset(
  call: WindowCall,
  context: ExpressionContext,
  index: number,
): number {
  const offset = requireValue(call.args[index], 'Missing window offset');
  const evaluate = compileExpression(offset, { ...context, columns: [] });
  return integer(evaluate([]), call.function.name, 1);
}

function nthValue(
  call: WindowCall,
  context: ExpressionContext,
): WindowOperation {
  validateArity(call, 2);
  const operand = requireValue(call.args[0], 'Missing NTH_VALUE operand');
  const input = compileExpression(operand, context);
  const type = expressionType(call, context);
  const ordinal = positiveOffset(call, context, 1);
  return async (rows, frame, signal, memory) => {
    const values = await readValues(
      rows,
      input,
      type,
      signal,
      memory,
      (row) => prepareSubqueriesInExpression(operand, row, context),
    );
    const valid = call.ignoreNulls
      ? await nonNullPositions(values, signal, memory)
      : undefined;
    return (position, peers) => {
      const [start, end] = frame(position, peers);
      if (start >= end) {
        return null;
      }
      const index = valid
        ? valid[firstNonNull(valid, start, false) + ordinal - 1]
        : start + ordinal - 1;
      return index !== undefined && index >= start && index < end
        ? requireValue(values[index], 'Missing NTH_VALUE result')
        : null;
    };
  };
}

const rankingNames = new Set([
  'row_number',
  'rank',
  'dense_rank',
  'percent_rank',
  'cume_dist',
]);

const orderedWindowFunctions = new Set(['lag', 'lead', 'nth_value']);

function requireOrdinaryNulls(call: WindowCall): void {
  if (call.ignoreNulls) {
    throw invalidArgument(
      `${call.function.name.toUpperCase()} does not take IGNORE NULLS`,
    );
  }
}

function validateWindowFrame(
  name: string,
  ordered: boolean,
  frame: WindowSpecification['frame'],
): void {
  if (
    !ordered &&
    (rankingNames.has(name) || name === 'ntile' ||
      orderedWindowFunctions.has(name))
  ) {
    throw invalidArgument(`${name.toUpperCase()} requires window ORDER BY`);
  }
  if (frame) {
    if (name === 'lead' || name === 'lag') {
      throw invalidArgument(
        `${name.toUpperCase()} does not allow a window frame`,
      );
    }
    if (rankingNames.has(name) || name === 'ntile') {
      const unit = name === 'cume_dist' ? 'range' : 'rows';
      if (
        frame.unit !== unit ||
        frame.start.type !== 'unbounded-preceding' ||
        frame.end.type !== 'current'
      ) {
        throw invalidArgument(
          `${name.toUpperCase()} requires ${unit.toUpperCase()} BETWEEN ` +
            'UNBOUNDED PRECEDING AND CURRENT ROW',
        );
      }
    }
  }
}

export function operation(
  call: WindowCall,
  context: ExpressionContext,
  ordered: boolean,
  frame: WindowSpecification['frame'],
): WindowOperation {
  const name = call.function.name;
  validateWindowFrame(name, ordered, frame);
  const firstValueFullPartition =
    name === 'first_value' &&
    ((!ordered && !frame) ||
      (frame?.start.type === 'unbounded-preceding' &&
        frame.end.type === 'unbounded-following'));
  if (firstValueFullPartition) {
    const aggregate = specification(call, context);
    return async (rows, _frame, signal, memory) => {
      const state = aggregate.create();
      for (const [index, row] of rows.entries()) {
        if (cooperativeYieldDue(signal, index + 1)) {
          await cooperativeYield(signal);
        }
        aggregate.add(state, row, memory);
      }
      const value = aggregate.finish(state);
      return () => value;
    };
  }
  if (aggregateName(name)) {
    const prefixFrame = frame
      ? frame.start.type === 'unbounded-preceding' &&
        frame.end.type === 'current'
      : ordered;
    const trailingCountFrame =
      name === 'count' &&
      frame?.unit === 'rows' &&
      frame.start.type === 'preceding' &&
      frame.end.type === 'current';
    const prefixAggregate = prefixFrame && [
      'count', 'sum', 'avg', 'min', 'max', 'first_value', 'last_value',
    ].includes(name);
    const aggregate = prepareFrameAggregate(
      call,
      context,
      prefixAggregate || trailingCountFrame,
      trailingCountFrame,
    );
    return async (rows, frame, signal, memory) => {
      const evaluate = await aggregate(rows, signal, memory);
      return async (position, peers) =>
        await evaluate(...frame(position, peers));
    };
  }
  if (call.filter || call.distinct) {
    throw invalidArgument(
      'FILTER and DISTINCT require an aggregate window function',
    );
  }
  if (rankingNames.has(name)) {
    validateArity(call, 0);
    requireOrdinaryNulls(call);
    return ranking(name);
  }
  if (name === 'ntile') {
    validateArity(call, 1);
    requireOrdinaryNulls(call);
    return ntile(positiveOffset(call, context, 0));
  }
  if (name === 'lead' || name === 'lag') {
    return navigation(call, context, name);
  }
  if (name === 'nth_value') {
    return nthValue(call, context);
  }
  throw new SqlError(
    'UNSUPPORTED_FEATURE',
    `Unsupported window function: ${name}`,
  );
}
