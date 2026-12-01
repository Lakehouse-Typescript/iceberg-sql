import { invalidArgument, SqlError } from '../../shared/errors.ts';
import type { Expr, ExprCall } from '../../parser/ast.ts';
import { rowCoefficient } from './column-aggregate-coefficient.ts';
import type { RowCoefficient } from './column-aggregate-coefficient.ts';
import type {
  Evaluate,
  ExpressionContext,
} from '../../expression/expression.ts';
import {
  columnAccess,
  compileExpression,
  decimalExpressionType,
  expressionType,
  isConstant,
} from '../../expression/expression.ts';
import { aggregateName } from './aggregate-functions.ts';
import type {
  AggregateKernel,
  AggregateName,
} from './aggregate-functions.ts';
import { aggregateKernel } from './aggregate-kernels.ts';
import { statisticsArity } from './aggregate-statistics.ts';
import { hashKey, keyPart, rowKey, truth } from '../../values/values.ts';
import type { HashKey, SqlRow, SqlType } from '../../values/values.ts';
import { isIntervalType } from '../../values/interval.ts';
import { requireValue } from '../../shared/require-value.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';

export type Accumulator = object & {
  distinctKeys?: Set<HashKey>;
  count?: bigint;
  factorizedDistinctCount?: bigint;
};

export interface AggregateSpec
  extends Pick<AggregateKernel<Accumulator>, 'create' | 'merge' | 'finish'> {
  readonly vector: VectorAggregate | undefined;
  add(state: Accumulator, row: SqlRow, memory?: MemoryReservation): void;
  addWeighted(
    state: Accumulator,
    row: SqlRow,
    weight: bigint,
    memory?: MemoryReservation,
  ): void;
  addFactorized?(
    state: Accumulator,
    rowCount: bigint,
    distinctCount: bigint,
  ): void;
}

export interface VectorAggregate {
  readonly slot: number | 'rows';
  readonly add: AggregateKernel<object>['add'];
}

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
      if (name === 'count' && (!filter || truth(filter(row)) === true)) {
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
    (name === 'count_if' || name === 'bool_and' || name === 'bool_or') &&
    input !== 'boolean' &&
    input !== 'unknown'
  ) {
    throw invalidArgument(`${label} expects a boolean argument`);
  }
  if (
    name.startsWith('bit_') &&
    !['integer', 'bigint', 'unknown'].includes(input)
  ) {
    throw invalidArgument(`${label} expects an integer argument`);
  }
  if (
    ((name === 'min' || name === 'max') && input === 'map') ||
    ((name === 'min_by' || name === 'max_by') && rank === 'map')
  ) {
    throw invalidArgument(`${label} expects an orderable argument`);
  }
  if (name === 'collect_set' && input === 'map') {
    throw invalidArgument(`${label} expects a value other than a map`);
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
  if (keys.has(key)) {
    return false;
  }
  memory?.value(key, memoryEstimateBytes.hashEntryKey);
  keys.add(key);
  return true;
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
  const { star, ordered, operands, input } = bindArguments(
    call,
    name,
    label,
    context,
  );
  const kernel = aggregateKernel(
    name,
    input,
    nullTreatment(call, ordered, label, context),
    input === 'decimal' && operands[0]
      ? decimalExpressionType(operands[0], context)
      : undefined,
  );
  const filter = call.filter && compileExpression(call.filter, context);
  if (
    call.filter &&
    !['boolean', 'unknown'].includes(expressionType(call.filter, context))
  ) {
    throw invalidArgument(`${label} FILTER expects a boolean predicate`);
  }
  const read: Evaluate[] = star
    ? [() => 1]
    : operands.map((argument) => compileExpression(argument, context));
  const distinct = call.distinct === 'distinct';
  const distinctCount = name === 'count' && distinct;
  const distinctKey =
    input === 'integer' || input === 'bigint' ? hashKey : keyPart;
  const addCount: AggregateKernel<Accumulator>['add'] = (
    state, value, _other, memory,
  ) => {
    if (value !== null) {
      const keys = distinctKeys(state);
      const key = distinctKey(value);
      if (memory) {
        addDistinctKey(keys, key, memory);
      } else {
        keys.add(key);
      }
    }
  };
  const directDecimalSum =
    name === 'sum' &&
    input === 'decimal' &&
    !distinct &&
    !call.filter &&
    decimalCoefficient &&
    kernel.addDecimalCoefficient;
  const add = directDecimalSum
    ? (state: Accumulator, row: SqlRow) => {
        const coefficient = decimalCoefficient.read(row);
        if (coefficient !== null) {
          kernel.addDecimalCoefficient?.(
            state,
            coefficient,
            decimalCoefficient.scale,
          );
        }
      }
    : rowAccumulator(
        read,
        kernel,
        name === 'count',
        distinct,
        addCount,
      );
  let vector: VectorAggregate | undefined;
  if (
    bindVectors &&
    (!distinct || distinctCount) &&
    !filter &&
    read.length === 1
  ) {
    vector = bindVector(
      star,
      call.args[0],
      context,
      distinctCount ? addCount : kernel.add,
    );
  }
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

export function prepareAggregateSpecifications(
  calls: readonly ExprCall[],
  context: ExpressionContext,
  aggregateContext: ExpressionContext,
  bindVectors: boolean,
) {
  const decimalCoefficients = new Map<ExprCall, RowCoefficient>();
  for (const call of calls) {
    if (
      call.function.name !== 'sum' ||
      call.distinct ||
      call.filter
    ) {
      continue;
    }
    const [argument] = call.args;
    if (!argument || argument.type !== 'binary') {
      continue;
    }
    const coefficient = rowCoefficient(argument, context);
    if (coefficient) {
      decimalCoefficients.set(call, coefficient);
    }
  }
  const computed = new Map(context.computed);
  const signatures = new Map<string, number>();
  const specs: AggregateSpec[] = [];
  const uniqueCalls: ExprCall[] = [];
  for (const call of calls) {
    const signature = JSON.stringify(call);
    let index = signatures.get(signature);
    if (index === undefined) {
      index = specs.length;
      signatures.set(signature, index);
      specs.push(
        specification(
          call,
          aggregateContext,
          bindVectors,
          decimalCoefficients.get(call),
        ),
      );
      uniqueCalls.push(call);
    }
    const slot = context.columns.length + index;
    computed.set(call, (row) =>
      requireValue(row[slot], 'Missing aggregate output'),
    );
  }
  return { computed, specs, uniqueCalls };
}
