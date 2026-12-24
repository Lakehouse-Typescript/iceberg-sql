import { invalidArgument, SqlError } from '../../shared/errors.ts';
import type { Expr, ExprCall } from '../../parser/ast.ts';
import type { RowCoefficient } from './column-aggregate-coefficient.ts';
import type {
  Evaluate,
  ExpressionContext,
} from '../../expression/expression.ts';
import {
  columnAccess,
  compileExpression,
  compileColumnExpression,
  decimalExpressionType,
  expressionType,
  isConstant,
} from '../../expression/expression.ts';
import { aggregateName } from './aggregate-functions.ts';
import type {
  AggregateKernel,
  AggregateName,
} from './aggregate-functions.ts';
import type {
  Accumulator,
  AggregateSpec,
  VectorAggregate,
} from './aggregate-specification-types.ts';
export type {
  Accumulator,
  AggregateSpec,
  VectorAggregate,
} from './aggregate-specification-types.ts';
import { aggregateKernel } from './aggregate-kernels.ts';
import { statisticsArity } from './aggregate-statistics.ts';
import { orderedStringSpecification } from './ordered-string-aggregate.ts';
import { percentileSpecification } from './percentile-aggregate.ts';
import { hashKey, keyPart, rowKey, truth } from '../../values/values.ts';
import type { HashKey, SqlType } from '../../values/values.ts';
import { isIntervalType } from '../../values/interval.ts';
import { requireValue } from '../../shared/require-value.ts';
import {
  addMemoryTrackedSetValue,
} from '../../runtime/working-memory.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';

function countValue(state: Accumulator): bigint {
  return requireValue(state.count, 'Missing count aggregate state');
}

function aggregateOperations(
  name: AggregateName,
  distinct: boolean,
  star: boolean,
  read: readonly Evaluate[],
  vector: VectorAggregate | undefined,
  filter: Evaluate | undefined,
  add: AggregateSpec['add'],
  distinctCount: boolean,
  kernel: AggregateKernel<Accumulator>,
): AggregateSpec {
  return {
    vector,
    create() {
      const state: Accumulator = kernel.create();
      if (distinct) {
        state.distinctKeys = new Set();
      }
      return state;
    },
    add: filter
      ? (state, row, memory) => {
          if (truth(filter(row)) === true) {
            add(state, row, memory);
          }
        }
      : add,
    addWeighted(state, row, weight, memory) {
      if (name === 'count' && distinct) {
        add(state, row, memory);
        return;
      }
      if (name === 'count') {
        if (filter && truth(filter(row)) !== true) {
          return;
        }
        if (
          weight === 0n ||
          !read.every((evaluate) => evaluate(row) !== null)
        ) {
          return;
        }
        state.count = countValue(state) + weight;
        return;
      }
      if (weight !== 1n) {
        throw new SqlError(
          'INTERNAL_ERROR',
          'Weighted rows require a supported COUNT aggregate',
        );
      }
      add(state, row, memory);
    },
    ...(name === 'count' && {
      addFactorized(
        state: Accumulator,
        rowCount: bigint,
        distinctCount: bigint,
      ) {
        if (distinct) {
          state.factorizedDistinctCount =
            (state.factorizedDistinctCount ?? 0n) + distinctCount;
          return;
        }
        if (!star) {
          throw new SqlError(
            'INTERNAL_ERROR',
            'Factorized rows require COUNT(*) or COUNT(DISTINCT ...)',
          );
        }
        state.count = countValue(state) + rowCount;
      },
    }),
    merge: kernel.merge,
    finish: distinctCount
      ? (state) =>
          state.factorizedDistinctCount ?? BigInt(distinctKeys(state).size)
      : kernel.finish,
  };
}

function validateArgumentTypes(
  name: AggregateName,
  label: string,
  types: readonly SqlType[],
): void {
  const [input = 'unknown', rank] = types;
  validateNumericArguments(name, label, types, input);
  validateBooleanArgument(name, label, input);
  validateBitArgument(name, label, input);
  validateOrderableArgument(name, label, input, rank);
  if (name === 'collect_set' && input === 'map') {
    throw invalidArgument(`${label} expects a value other than a map`);
  }
}

function validateNumericArguments(
  name: AggregateName,
  label: string,
  types: readonly SqlType[],
  input: SqlType,
): void {
  const numeric = (type: SqlType) =>
    ['unknown', 'integer', 'bigint', 'double', 'decimal'].includes(type);
  if (
    (statisticsArity(name) || name === 'regr_count') &&
    !types.every(numeric)
  ) {
    throw invalidArgument(`${label} expects numeric arguments`);
  }
  if (
    (name === 'sum' || name === 'avg') &&
    !numeric(input) &&
    !isIntervalType(input)
  ) {
    throw invalidArgument(`${label} expects a numeric or interval argument`);
  }
  if (
    name === 'approx_count_distinct' &&
    (input === 'file' || input === 'variant')
  ) {
    throw invalidArgument(`${label} expects a value that can be used as a key`);
  }
}

function validateBooleanArgument(
  name: AggregateName,
  label: string,
  input: SqlType,
): void {
  if (
    (name === 'count_if' || name === 'bool_and' || name === 'bool_or') &&
    input !== 'boolean' &&
    input !== 'unknown'
  ) {
    throw invalidArgument(`${label} expects a boolean argument`);
  }
}

function validateBitArgument(
  name: AggregateName,
  label: string,
  input: SqlType,
): void {
  if (
    name.startsWith('bit_') &&
    !['integer', 'bigint', 'unknown'].includes(input)
  ) {
    throw invalidArgument(`${label} expects an integer argument`);
  }
}

function validateOrderableArgument(
  name: AggregateName,
  label: string,
  input: SqlType,
  rank: SqlType | undefined,
): void {
  if (
    ((name === 'min' || name === 'max') && input === 'map') ||
    ((name === 'min_by' || name === 'max_by') && rank === 'map')
  ) {
    throw invalidArgument(`${label} expects an orderable argument`);
  }
}

function bindArguments(
  call: ExprCall,
  name: AggregateName,
  label: string,
  context: ExpressionContext,
) {
  const ordered = name === 'first' || name === 'last';
  const ranked = name === 'min_by' || name === 'max_by';
  const width =
    statisticsArity(name) ?? (ranked || name === 'regr_count' ? 2 : 1);
  const { args } = call;
  if (
    args.length < width ||
    (name !== 'count' && args.length > width + Number(ordered))
  ) {
    throw invalidArgument(`Invalid arguments for ${label}`);
  }
  const star = args.some((item) => item.type === 'ref' && item.name === '*');
  if (star && (name !== 'count' || call.distinct || args.length !== 1)) {
    throw invalidArgument(`Invalid ${label}(*)`);
  }
  const operands = star ? [] : args.slice(0, ordered ? 1 : args.length);
  const types = operands.map((argument) => expressionType(argument, context));
  validateArgumentTypes(name, label, types);
  return { star, ordered, operands, input: types[0] ?? 'unknown' };
}

function nullTreatment(
  call: ExprCall,
  ordered: boolean,
  label: string,
  context: ExpressionContext,
): boolean {
  if (!ordered && call.ignoreNulls !== undefined) {
    throw invalidArgument(`${label} does not take a null treatment clause`);
  }
  const option = ordered ? call.args[1] : undefined;
  if (!option) {
    return call.ignoreNulls ?? false;
  }
  if (!isConstant(option, context)) {
    throw invalidArgument(`${label} null treatment must be a constant boolean`);
  }
  const constant = compileExpression(option, context)([]);
  if (typeof constant !== 'boolean') {
    throw invalidArgument(`${label} null treatment must be a constant boolean`);
  }
  return call.ignoreNulls ?? constant;
}

function distinctKeys(state: Accumulator): Set<HashKey> {
  return requireValue(state.distinctKeys, 'Missing distinct aggregate state');
}

function addDistinctKey(
  keys: Set<HashKey>,
  key: HashKey,
  memory?: MemoryReservation,
): boolean {
  return addMemoryTrackedSetValue(keys, key, memory);
}

function rowAccumulator(
  read: readonly Evaluate[],
  kernel: AggregateKernel<object>,
  count: boolean,
  distinct: boolean,
  addCount: AggregateKernel<Accumulator>['add'],
): AggregateSpec['add'] {
  const first = requireValue(read[0], 'Missing aggregate operand');
  const second = read.length > 1 ? read[1] : undefined;
  if (count && second) {
    if (distinct) {
      return (state, row, memory) => {
        const tuple = read.map((evaluate) => evaluate(row));
        if (!tuple.includes(null)) {
          const keys = distinctKeys(state);
          const key = rowKey(tuple);
          if (memory) {
            addDistinctKey(keys, key, memory);
          } else {
            keys.add(key);
          }
        }
      };
    }
    return (state, row) => {
      if (read.every((evaluate) => evaluate(row) !== null)) {
        kernel.add(state, 1, null);
      }
    };
  }
  if (count && distinct) {
    return (state, row, memory) => addCount(state, first(row), null, memory);
  }
  if (distinct) {
    return (state, row, memory) => {
      const value = first(row);
      const other = second ? second(row) : null;
      const key = second ? rowKey([value, other]) : keyPart(value);
      if (addDistinctKey(distinctKeys(state), key, memory)) {
        kernel.add(state, value, other, memory);
      }
    };
  }
  return (state, row, memory) => {
    const value = first(row);
    const other = second ? second(row) : null;
    kernel.add(state, value, other, memory);
  };
}

function bindVector(
  star: boolean,
  argument: Expr | undefined,
  context: ExpressionContext,
  add: VectorAggregate['add'],
): VectorAggregate | undefined {
  if (star) {
    return { slot: 'rows', add };
  }
  if (argument?.type === 'ref' && !context.computed?.has(argument)) {
    const { index, path } = columnAccess(context.columns, argument);
    if (!path.length) {
      return { slot: index, add };
    }
  }
}

function approximateDistinctEstimate(
  call: ExprCall,
  name: AggregateName,
  operands: readonly Expr[],
  context: ExpressionContext,
): number | undefined {
  const argument = operands[0];
  if (
    name !== 'approx_count_distinct' ||
    !context.useDistinctStatistics ||
    call.over ||
    call.filter ||
    argument?.type !== 'ref' ||
    context.computed?.has(argument)
  ) {
    return;
  }
  const access = columnAccess(context.columns, argument);
  return access.path.length ? undefined : access.column.distinctValues;
}

function aggregateFilter(
  call: ExprCall,
  label: string,
  context: ExpressionContext,
): Evaluate | undefined {
  const filter = call.filter && compileExpression(call.filter, context);
  if (
    call.filter &&
    !['boolean', 'unknown'].includes(expressionType(call.filter, context))
  ) {
    throw invalidArgument(`${label} FILTER expects a boolean predicate`);
  }
  return filter || undefined;
}

function aggregateAdd(
  call: ExprCall,
  name: AggregateName,
  input: SqlType,
  distinct: boolean,
  operands: readonly Expr[],
  read: readonly Evaluate[],
  kernel: AggregateKernel<Accumulator>,
  decimalCoefficient: RowCoefficient | undefined,
  addCount: AggregateKernel<Accumulator>['add'],
): AggregateSpec['add'] {
  const argument = operands[0];
  if (
    name === 'sum' && input === 'decimal' && !distinct && !call.filter &&
    decimalCoefficient && kernel.addDecimalCoefficient && argument
  ) {
    return (state, row) => {
      const coefficient = decimalCoefficient.read(row);
      if (coefficient !== null) {
        kernel.addDecimalCoefficient?.(
          state, coefficient, decimalCoefficient.scale,
        );
      }
    };
  }
  return rowAccumulator(
    read, kernel, name === 'count', distinct, addCount,
  );
}

function distinctCountAdd(
  input: SqlType,
): AggregateKernel<Accumulator>['add'] {
  const distinctKey =
    input === 'integer' || input === 'bigint' ? hashKey : keyPart;
  return (state, value, _other, memory) => {
    if (value === null) {return;}
    const keys = distinctKeys(state);
    const key = distinctKey(value);
    if (memory) {
      addDistinctKey(keys, key, memory);
    } else {
      keys.add(key);
    }
  };
}

function aggregateVector(
  bindVectors: boolean,
  distinct: boolean,
  distinctCount: boolean,
  filter: Evaluate | undefined,
  read: readonly Evaluate[],
  star: boolean,
  call: ExprCall,
  context: ExpressionContext,
  addCount: AggregateKernel<Accumulator>['add'],
  kernel: AggregateKernel<Accumulator>,
): VectorAggregate | undefined {
  if (
    !bindVectors || (distinct && !distinctCount) || read.length !== 1
  ) {
    return;
  }
  const vector = bindVector(
    star,
    call.args[0],
    context,
    distinctCount ? addCount : kernel.add,
  );
  return vector && filter && call.filter
    ? { ...vector, filter: compileColumnExpression(call.filter, context) }
    : vector;
}

export function specification(
  call: ExprCall,
  context: ExpressionContext,
  bindVectors = false,
  decimalCoefficient?: RowCoefficient,
): AggregateSpec {
  const label = call.function.name.toUpperCase();
  const name = requireValue(
    aggregateName(call.function.name),
    `Unknown aggregate: ${label}`,
  );
  if (name === 'listagg') {
    return orderedStringSpecification(call, context);
  }
  if (name === 'median' || name === 'percentile_cont' ||
      name === 'percentile_disc' || name === 'percentile_approx') {
    return percentileSpecification(call, name, context);
  }
  const { star, ordered, operands, input } = bindArguments(
    call,
    name,
    label,
    context,
  );
  const distinctEstimate = approximateDistinctEstimate(
    call, name, operands, context,
  );
  const kernel = aggregateKernel(
    name,
    input,
    nullTreatment(call, ordered, label, context),
    input === 'decimal' && operands[0]
      ? decimalExpressionType(operands[0], context)
      : undefined,
    distinctEstimate,
  );
  const filter = aggregateFilter(call, label, context);
  const read: Evaluate[] = star
    ? [() => 1]
    : operands.map((argument) => compileExpression(argument, context));
  const distinct =
    call.distinct === 'distinct' && name !== 'approx_count_distinct';
  const distinctCount = name === 'count' && distinct;
  const addCount = distinctCountAdd(input);
  const add = aggregateAdd(
    call, name, input, distinct, operands, read, kernel,
    decimalCoefficient, addCount,
  );
  const vector = aggregateVector(
    bindVectors, distinct, distinctCount, filter, read, star, call, context,
    addCount, kernel,
  );
  return aggregateOperations(
    name,
    distinct,
    star,
    read,
    vector,
    filter,
    add,
    distinctCount,
    kernel,
  );
}
