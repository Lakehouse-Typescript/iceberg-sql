import type { ExprCall } from '../../parser/ast.ts';
import type { ExpressionContext } from '../../expression/expression.ts';
import {
  compileExpression,
  expressionType,
  isConstant,
} from '../../expression/expression.ts';
import { invalidArgument, SqlError } from '../../shared/errors.ts';
import { requireValue } from '../../shared/require-value.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import { valueBytes } from '../../runtime/working-memory.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';
import {
  compare,
  isDecimal,
  isList,
  sqlNumber,
  truth,
} from '../../values/values.ts';
import type { SqlValue } from '../../values/values.ts';
import type {
  Accumulator,
  AggregateSpec,
} from './aggregate-specification-types.ts';

type PercentileName =
  'median' | 'percentile_cont' | 'percentile_disc' | 'percentile_approx';
type Value = Exclude<SqlValue, null>;
interface Sample {
  value: Value;
  gap: number;
  delta: number;
}
type State = Accumulator & {
  readonly [brand]: true;
  size: number;
  head: Value[];
  samples: Sample[];
  memory?: MemoryReservation;
};
const brand = Symbol('percentile-state');
const headSize = 4096;
const compressionSize = 10000;
const sampleBytes = 48;

function isPercentileState(state: Accumulator): state is State {
  return brand in state && state[brand] === true;
}

function stateOf(state: Accumulator): State {
  if (!isPercentileState(state)) {
    throw new SqlError('INTERNAL_ERROR', 'Invalid percentile state');
  }
  return state;
}

function at<T>(values: readonly T[], index: number): T {
  return requireValue(values[index], 'Invalid percentile state');
}

function numeric(
  value: SqlValue,
): value is number | bigint | Extract<SqlValue, { kind: 'decimal' }> {
  return (
    typeof value === 'number' || typeof value === 'bigint' || isDecimal(value)
  );
}

function fraction(value: SqlValue, label: string): number | null {
  if (value === null) {
    return null;
  }
  if (!numeric(value)) {
    throw invalidArgument(`${label} percentage must be numeric`);
  }
  const result = sqlNumber(value);
  if (!Number.isFinite(result) || result < 0 || result > 1) {
    throw invalidArgument(`${label} percentage must be between 0 and 1`);
  }
  return result;
}

function compress(
  samples: readonly Sample[],
  threshold: number,
  memory?: MemoryReservation,
): Sample[] {
  if (samples.length < 3) {
    return [...samples];
  }
  const reversed: Sample[] = [];
  let head = at(samples, samples.length - 1);
  for (let index = samples.length - 2; index >= 1; index--) {
    const sample = at(samples, index);
    if (sample.gap + head.gap + head.delta < threshold) {
      head = { ...head, gap: head.gap + sample.gap };
      memory?.adjust(-sampleBytes - valueBytes(sample.value));
    } else {
      reversed.push(head);
      head = sample;
    }
  }
  reversed.push(head, at(samples, 0));
  return reversed.reverse();
}

function flush(state: State, error: number, force: boolean): void {
  if (!state.head.length) {
    if (force) {
      state.samples = compress(
        state.samples,
        2 * error * state.size,
        state.memory,
      );
    }
    return;
  }
  const head = state.head.sort(compare);
  const samples: Sample[] = [];
  let index = 0;
  let size = state.size - head.length;
  for (let position = 0; position < head.length; position++) {
    const value = at(head, position);
    while (
      index < state.samples.length &&
      compare(at(state.samples, index).value, value) <= 0
    ) {
      samples.push(at(state.samples, index++));
    }
    size++;
    const edge =
      samples.length === 0 ||
      (index === state.samples.length && position === head.length - 1);
    samples.push({
      value,
      gap: 1,
      delta: edge ? 0 : Math.floor(2 * error * size),
    });
  }
  while (index < state.samples.length) {
    samples.push(at(state.samples, index++));
  }
  state.head = [];
  state.samples =
    force || samples.length >= compressionSize
      ? compress(samples, 2 * error * state.size, state.memory)
      : samples;
}

function quantile(state: State, error: number, probability: number): Value {
  const samples = state.samples;
  if (probability <= error) {
    return at(samples, 0).value;
  }
  if (probability >= 1 - error) {
    return at(samples, samples.length - 1).value;
  }
  const rank = Math.ceil(probability * state.size);
  const tolerance = Math.floor(
    samples.reduce(
      (max, sample) => Math.max(max, sample.gap + sample.delta),
      0,
    ) / 2,
  );
  let minimum = at(samples, 0).gap;
  for (let index = 0; index < samples.length - 1; index++) {
    const sample = at(samples, index);
    if (
      minimum + sample.delta - tolerance <= rank &&
      rank <= minimum + tolerance
    ) {
      return sample.value;
    }
    minimum += at(samples, index + 1).gap;
  }
  return at(samples, samples.length - 1).value;
}

function mergeSummaries(left: State, right: State, error: number): State {
  flush(left, error, true);
  flush(right, error, true);
  const samples: Sample[] = [];
  const leftDelta = Math.floor(2 * error * right.size);
  const rightDelta = Math.floor(2 * error * left.size);
  let a = 0,
    b = 0;
  while (a < left.samples.length && b < right.samples.length) {
    if (compare(at(left.samples, a).value, at(right.samples, b).value) < 0) {
      const sample = at(left.samples, a++);
      samples.push({
        ...sample,
        delta: sample.delta + (b > 0 ? leftDelta : 0),
      });
    } else {
      const sample = at(right.samples, b++);
      samples.push({
        ...sample,
        delta: sample.delta + (a > 0 ? rightDelta : 0),
      });
    }
  }
  while (a < left.samples.length) {
    samples.push(at(left.samples, a++));
  }
  while (b < right.samples.length) {
    samples.push(at(right.samples, b++));
  }
  const size = left.size + right.size;
  return {
    [brand]: true,
    size,
    head: [],
    samples: compress(samples, 2 * error * size),
  };
}

function percentileArgument(
  call: ExprCall,
  name: PercentileName,
  context: ExpressionContext,
  label: string,
) {
  const ordering = call.withinGroup;
  const ordered = ordering !== undefined;
  const minimum = name === 'median' ? 1 : 2;
  const maximum = name === 'percentile_approx' ? 3 : minimum;
  if (
    call.distinct ||
    call.ignoreNulls !== undefined ||
    (ordered &&
      (name === 'median' ||
        name === 'percentile_approx' ||
        ordering.length !== 1 ||
        call.args.length !== 1)) ||
    (!ordered && (call.args.length < minimum || call.args.length > maximum))
  ) {
    throw invalidArgument(`Invalid arguments for ${label}`);
  }
  const argument = ordered ? ordering[0]?.by : call.args[0];
  if (!argument || (argument.type === 'ref' && argument.name === '*')) {
    throw invalidArgument(`Invalid ${label} argument`);
  }
  const input = expressionType(argument, context);
  const numericTypes = ['unknown', 'integer', 'bigint', 'double', 'decimal'];
  if (name !== 'percentile_disc' && !numericTypes.includes(input)) {
    throw invalidArgument(`${label} expects a numeric argument`);
  }
  if (
    name === 'percentile_disc' &&
    ['map', 'struct', 'variant', 'file', 'geometry', 'geography'].includes(
      input,
    )
  ) {
    throw invalidArgument(`${label} expects an orderable argument`);
  }
  return { argument, descending: ordering?.[0]?.order === 'DESC' };
}

function constantArgument(
  call: ExprCall,
  index: number,
  context: ExpressionContext,
  label: string,
): SqlValue | undefined {
  const expression = call.args[index];
  if (!expression) {
    return;
  }
  if (!isConstant(expression, context)) {
    throw invalidArgument(`${label} percentage and accuracy must be constant`);
  }
  return compileExpression(expression, context)([]);
}

function percentileOptions(
  call: ExprCall,
  name: PercentileName,
  context: ExpressionContext,
  label: string,
) {
  const percentage =
    name === 'median'
      ? 0.5
      : constantArgument(call, call.withinGroup ? 0 : 1, context, label);
  if (percentage === undefined) {
    throw invalidArgument(`${label} requires a percentage`);
  }
  const arrayResult = isList(percentage);
  const percentages = arrayResult
    ? percentage.elements.map((value) => fraction(value, label))
    : [fraction(percentage, label)];
  const accuracy =
    name === 'percentile_approx'
      ? constantArgument(call, 2, context, label)
      : undefined;
  let accuracyValue = 10000;
  if (accuracy !== undefined) {
    const accuracyExpression = call.args[2];
    const accuracyType =
      accuracyExpression && expressionType(accuracyExpression, context);
    if (
      !numeric(accuracy) ||
      !['integer', 'bigint'].includes(accuracyType ?? 'unknown')
    ) {
      throw invalidArgument(`${label} accuracy must be a positive integer`);
    }
    accuracyValue = sqlNumber(accuracy);
    if (
      !Number.isSafeInteger(accuracyValue) ||
      accuracyValue < 1 ||
      accuracyValue > 2147483647
    ) {
      throw invalidArgument(
        `${label} accuracy must be between 1 and 2147483647`,
      );
    }
  }
  return { arrayResult, percentages, error: 1 / accuracyValue };
}

export function percentileSpecification(
  call: ExprCall,
  name: PercentileName,
  context: ExpressionContext,
): AggregateSpec {
  const label = call.function.name.toUpperCase();
  const { argument, descending } = percentileArgument(
    call,
    name,
    context,
    label,
  );
  const { arrayResult, percentages, error } = percentileOptions(
    call,
    name,
    context,
    label,
  );
  if (
    call.filter &&
    !['boolean', 'unknown'].includes(expressionType(call.filter, context))
  ) {
    throw invalidArgument(`${label} FILTER expects a boolean predicate`);
  }
  const filter = call.filter && compileExpression(call.filter, context);
  const read = compileExpression(argument, context);
  const approximate = name === 'percentile_approx';
  const add: AggregateSpec['add'] = (state, row, memory) => {
    if (filter && truth(filter(row)) !== true) {
      return;
    }
    const value = read(row);
    if (value === null) {
      return;
    }
    if (name !== 'percentile_disc' && !numeric(value)) {
      throw invalidArgument(`${label} expects a numeric argument`);
    }
    const current = stateOf(state);
    memory?.value(
      value,
      approximate ? sampleBytes : memoryEstimateBytes.aggregateValue,
    );
    if (memory) {
      current.memory = memory;
    }
    current.head.push(value);
    current.size++;
    if (approximate && current.head.length >= headSize) {
      flush(current, error, false);
    }
  };
  return {
    vector: undefined,
    create: (): State => ({ [brand]: true, size: 0, head: [], samples: [] }),
    add,
    addWeighted(state, row, weight, memory) {
      if (weight !== 1n) {
        throw new SqlError(
          'INTERNAL_ERROR',
          'Weighted percentile rows are unsupported',
        );
      }
      add(state, row, memory);
    },
    merge(left, right): State {
      const a = stateOf(left),
        b = stateOf(right);
      if (!a.size) {
        return b;
      }
      if (!b.size) {
        return a;
      }
      return approximate
        ? mergeSummaries(a, b, error)
        : {
            [brand]: true,
            size: a.size + b.size,
            head: [...a.head, ...b.head],
            samples: [],
          };
    },
    finish(state) {
      const current = stateOf(state);
      if (!current.size) {
        return null;
      }
      if (approximate) {
        flush(current, error, true);
      }
      const sorted = approximate
        ? []
        : [...current.head].sort(
            (a, b) => (descending ? -1 : 1) * compare(a, b),
          );
      const values: SqlValue[] = percentages.map((p) => {
        if (p === null) {
          return null;
        }
        if (approximate) {
          return quantile(current, error, p);
        }
        if (name === 'percentile_disc') {
          return at(sorted, Math.max(0, Math.ceil(p * sorted.length) - 1));
        }
        const position = p * (sorted.length - 1);
        const low = Math.floor(position),
          high = Math.ceil(position);
        const a = sqlNumber(at(sorted, low)),
          b = sqlNumber(at(sorted, high));
        const weight = position - low;
        return low === high ? a : a * (1 - weight) + b * weight;
      });
      return arrayResult ? { kind: 'list', elements: values } : at(values, 0);
    },
  };
}
