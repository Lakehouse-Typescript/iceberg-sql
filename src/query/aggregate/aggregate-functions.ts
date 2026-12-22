import { isIntervalType } from '../../values/interval.ts';
import { arithmeticType } from '../../values/values.ts';
import type { SqlType, SqlValue } from '../../values/values.ts';
import type { MemoryReservation } from '../../runtime/working-memory.ts';

function aliases<const Name extends string>(
  lookup: Record<string, Name>,
): ReadonlyMap<string, Name> {
  return new Map(Object.entries(lookup));
}

const functions = aliases({
  count: 'count',
  count_if: 'count_if',
  approx_count_distinct: 'approx_count_distinct',
  approx_distinct: 'approx_count_distinct',
  sum: 'sum',
  avg: 'avg',
  mean: 'avg',
  min: 'min',
  max: 'max',
  every: 'bool_and',
  bool_and: 'bool_and',
  any: 'bool_or',
  some: 'bool_or',
  bool_or: 'bool_or',
  bit_and: 'bit_and',
  bit_or: 'bit_or',
  bit_xor: 'bit_xor',
  first: 'first',
  first_value: 'first',
  any_value: 'first',
  last: 'last',
  last_value: 'last',
  min_by: 'min_by',
  max_by: 'max_by',
  array_agg: 'collect_list',
  collect_list: 'collect_list',
  collect_set: 'collect_set',
  listagg: 'listagg',
  string_agg: 'listagg',
  median: 'median',
  percentile: 'percentile_cont',
  percentile_cont: 'percentile_cont',
  quantile_cont: 'percentile_cont',
  percentile_disc: 'percentile_disc',
  quantile_disc: 'percentile_disc',
  percentile_approx: 'percentile_approx',
  approx_percentile: 'percentile_approx',
  approx_quantile: 'percentile_approx',
  variance: 'var_samp',
  var_samp: 'var_samp',
  var_pop: 'var_pop',
  std: 'stddev_samp',
  stddev: 'stddev_samp',
  stddev_samp: 'stddev_samp',
  stddev_pop: 'stddev_pop',
  skewness: 'skewness',
  kurtosis: 'kurtosis',
  covar_pop: 'covar_pop',
  covar_samp: 'covar_samp',
  corr: 'corr',
  regr_count: 'regr_count',
  regr_avgx: 'regr_avgx',
  regr_avgy: 'regr_avgy',
  regr_slope: 'regr_slope',
  regr_intercept: 'regr_intercept',
  regr_r2: 'regr_r2',
  regr_sxx: 'regr_sxx',
  regr_sxy: 'regr_sxy',
  regr_syy: 'regr_syy',
});

export type AggregateName = NonNullable<ReturnType<typeof functions.get>>;

export function aggregateName(name: string): AggregateName | undefined {
  return functions.get(name);
}

export function inputValueAggregate(name: AggregateName): boolean {
  return (
    name === 'first' ||
    name === 'last' ||
    name === 'min' ||
    name === 'max' ||
    name === 'min_by' ||
    name === 'max_by'
  );
}

export function collectionAggregate(name: AggregateName): boolean {
  return name === 'collect_list' || name === 'collect_set';
}

function averageResult(input: SqlType): SqlType {
  if (input === 'decimal') {
    return 'decimal';
  }
  return isIntervalType(input)
    ? arithmeticType('/', input, 'bigint')
    : 'double';
}

export function aggregateResult(name: AggregateName, input: SqlType): SqlType {
  if (percentileValueTypes.has(name)) {
    return input;
  }
  switch (name) {
    case 'count':
    case 'count_if':
    case 'regr_count':
    case 'approx_count_distinct':
      return 'bigint';
    case 'bool_and':
    case 'bool_or':
      return 'boolean';
    case 'first':
    case 'last':
    case 'min':
    case 'max':
    case 'min_by':
    case 'max_by':
    case 'bit_and':
    case 'bit_or':
    case 'bit_xor':
      return input;
    case 'collect_list':
    case 'collect_set':
      return 'list';
    case 'listagg':
      return input === 'binary' ? 'binary' : 'string';
    case 'sum':
      if (input === 'unknown') {
        return 'double';
      }
      return input === 'integer' ? 'bigint' : input;
    case 'avg':
      return averageResult(input);
    default:
      return 'double';
  }
}

const percentileValueTypes: ReadonlySet<AggregateName> = new Set([
  'percentile_disc', 'percentile_approx',
]);

export interface AggregateKernel<State extends object> {
  create(): State;
  add(
    state: State,
    value: SqlValue,
    other: SqlValue,
    memory?: MemoryReservation,
  ): void;
  addDecimalCoefficient?(
    state: State,
    coefficient: number | bigint,
    scale: number,
  ): void;
  merge(left: State, right: State): State;
  finish(state: State): SqlValue;
}

export function eraseAggregateState<State extends object>(
  kernel: AggregateKernel<State>,
): AggregateKernel<object> {
  // A bound aggregate only passes back states made by this kernel.
  return kernel;
}
