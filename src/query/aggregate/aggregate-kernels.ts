import { SqlError } from '../../shared/errors.ts';
import {
  maximumDecimalPrecision,
  signed64Bits,
} from '../../values/constants.ts';
import { eraseAggregateState } from './aggregate-functions.ts';
import type {
  AggregateKernel,
  AggregateName,
} from './aggregate-functions.ts';
import { statisticsArity, statisticsKernel } from './aggregate-statistics.ts';
import {
  arithmetic,
  compare,
  decimal,
  exactInteger,
  isDecimal,
  isInterval,
  keyPart,
  power10,
  promoteValue,
  signedInteger,
  sqlNumber,
  truth,
} from '../../values/values.ts';
import type { SqlType, SqlValue } from '../../values/values.ts';
import { decimalAggregateType } from '../../values/decimal-type.ts';
import { valueBytes } from '../../runtime/working-memory.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';

interface CountState {
  count: bigint;
}

function countKernel(
  name: 'count' | 'count_if' | 'regr_count',
): AggregateKernel<CountState> {
  return {
    create: () => ({ count: 0n }),
    add(state, value, other) {
      if (value === null) {
        return;
      }
      if (
        (name === 'count_if' && truth(value) !== true) ||
        (name === 'regr_count' && other === null)
      ) {
        return;
      }
      state.count++;
    },
    merge: (left, right) => ({ count: left.count + right.count }),
    finish: (state) => state.count,
  };
}

interface ValueState<Value extends SqlValue = SqlValue> {
  value: Value;
}
type NonNull = Exclude<SqlValue, null>;

function valueKernel<Value extends NonNull>(
  reduce: (left: Value, right: Value) => Value,
  normalize: (value: NonNull) => Value,
  finish: (value: SqlValue) => SqlValue = (value) => value,
): AggregateKernel<ValueState<Value | null>> {
  const combine = (left: Value | null, right: Value | null) => {
    if (left === null) {
      return right;
    }
    if (right === null) {
      return left;
    }
    return reduce(left, right);
  };
  return {
    create: () => ({ value: null }),
    add(state, value, _other, memory) {
      if (value !== null) {
        const next = combine(state.value, normalize(value));
        memory?.adjust(valueBytes(next) - valueBytes(state.value));
        state.value = next;
      }
    },
    merge: (left, right) => ({ value: combine(left.value, right.value) }),
    finish: ({ value }) => finish(value),
  };
}

interface SumState extends ValueState, CountState {}

interface DecimalSumState extends CountState {
  coefficient: number | bigint;
  scale?: number;
}

function decimalSumKernel(
  name: 'sum' | 'avg',
  input: DecimalType | undefined,
): AggregateKernel<DecimalSumState> {
  const mean = name === 'avg';
  const precision = mean
    ? undefined
    : decimalAggregateType(
        'sum',
        input ?? { precision: maximumDecimalPrecision, scale: 0 },
      ).precision;
  const limit = precision === undefined ? undefined : power10(precision);
  const numberLimit = precision === undefined ? undefined : Number(limit);
  function accumulate(
    state: DecimalSumState,
    coefficient: number | bigint,
    scale: number,
  ) {
    if (state.scale === undefined) {
      state.scale = scale;
    } else if (state.scale < scale) {
      state.coefficient =
        BigInt(state.coefficient) * power10(scale - state.scale);
      state.scale = scale;
    } else if (state.scale > scale) {
      coefficient = BigInt(coefficient) * power10(state.scale - scale);
    }
    if (
      typeof state.coefficient === 'number' &&
      typeof coefficient === 'number'
    ) {
      const sum = state.coefficient + coefficient;
      state.coefficient = Number.isSafeInteger(sum)
        ? sum
        : BigInt(state.coefficient) + BigInt(coefficient);
    } else {
      state.coefficient = BigInt(state.coefficient) + BigInt(coefficient);
    }
  }
  function checkSumRange(state: DecimalSumState) {
    if (limit === undefined || state.scale === undefined) {
      return;
    }
    if (typeof state.coefficient === 'number') {
      if (
        numberLimit === undefined ||
        numberLimit > Number.MAX_SAFE_INTEGER
      ) {
        return;
      }
      if (
        state.coefficient >= numberLimit ||
        state.coefficient <= -numberLimit
      ) {
        throw new SqlError(
          'NUMERIC_OUT_OF_RANGE',
          'Decimal exceeds target precision',
        );
      }
      return;
    }
    if (state.coefficient >= limit || state.coefficient <= -limit) {
      throw new SqlError(
        'NUMERIC_OUT_OF_RANGE',
        'Decimal exceeds target precision',
      );
    }
  }
  return {
    create: () => ({ coefficient: 0, count: 0n }),
    addDecimalCoefficient(state, coefficient, scale) {
      accumulate(state, coefficient, scale);
      checkSumRange(state);
      if (mean) {
        state.count++;
      }
    },
    add(state, value) {
      if (value === null) {
        return;
      }
      const promoted = promoteValue(value, 'decimal');
      if (!isDecimal(promoted)) {
        throw new SqlError(
          'INTERNAL_ERROR',
          'Expected a decimal aggregate value',
        );
      }
      const { coefficient, scale } = promoted;
      accumulate(state, coefficient, scale);
      checkSumRange(state);
      if (mean) {
        state.count++;
      }
    },
    merge(left, right) {
      if (right.scale === undefined) {
        return left;
      }
      const merged = { ...left, count: left.count + right.count };
      accumulate(merged, right.coefficient, right.scale);
      return merged;
    },
    finish({ coefficient, scale, count }) {
      if (scale === undefined) {
        return null;
      }
      return finishDecimalAggregate(
        name, decimal(BigInt(coefficient), scale), count, input,
      );
    },
  };
}

interface IntegerSumState extends CountState {
  value: number | bigint | null;
}

function integerSumKernel(mean: boolean): AggregateKernel<IntegerSumState> {
  const combine = (
    left: IntegerSumState['value'],
    right: IntegerSumState['value'],
  ): IntegerSumState['value'] => {
    if (left === null) {
      return right === null || mean
        ? right
        : signedInteger(BigInt(right), signed64Bits);
    }
    if (right === null) {
      return left;
    }
    if (typeof left === 'number' && typeof right === 'number') {
      const sum = left + right;
      if (Number.isSafeInteger(sum)) {
        return sum;
      }
    }
    const sum = BigInt(left) + BigInt(right);
    return mean ? sum : signedInteger(sum, signed64Bits);
  };
  return {
    create: () => ({ value: null, count: 0n }),
    add(state, value) {
      if (value === null) {
        return;
      }
      const integer =
        typeof value === 'number' && Number.isSafeInteger(value)
          ? value
          : exactInteger(value);
      state.value = combine(state.value, integer);
      if (mean) {
        state.count++;
      }
    },
    merge(left, right) {
      let value: IntegerSumState['value'];
      if (left.value === null) {
        value = right.value;
      } else if (right.value === null) {
        value = left.value;
      } else {
        value = BigInt(left.value) + BigInt(right.value);
      }
      return { value, count: left.count + right.count };
    },
    finish: ({ value, count }) => {
      if (value === null) {
        return null;
      }
      if (mean) {
        return Number(value) / Number(count);
      }
      return signedInteger(BigInt(value), signed64Bits);
    },
  };
}

function sumKernel(
  name: 'avg' | 'sum',
  type: SqlType,
): AggregateKernel<SumState> {
  const mean = name === 'avg';
  const combine = (left: SqlValue, right: SqlValue) => {
    if (left === null) {
      return right;
    }
    if (right === null) {
      return left;
    }
    return arithmetic('+', left, right, type);
  };
  return {
    create: () => ({ count: 0n, value: null }),
    add(state, value) {
      if (value === null) {
        return;
      }
      state.value =
        state.value === null
          ? promoteValue(value, type)
          : arithmetic('+', state.value, value, type);
      if (mean) {
        state.count++;
      }
    },
    merge: (left, right) => ({
      count: left.count + right.count,
      value: combine(left.value, right.value),
    }),
    finish({ value, count }) {
      if (!mean || value === null) {
        return value;
      }
      if (isInterval(value)) {
        return arithmetic('/', value, count);
      }
      return sqlNumber(value) / Number(count);
    },
  };
}

interface ChoiceState extends ValueState {
  found: boolean;
  rank: SqlValue;
}

function choiceKernel(
  name: 'first' | 'last' | 'min_by' | 'max_by',
  ignoreNulls: boolean,
): AggregateKernel<ChoiceState> {
  const ranked = name === 'min_by' || name === 'max_by';
  const replace = (state: ChoiceState, rank: SqlValue) => {
    if (!state.found || name === 'last') {
      return true;
    }
    if (!ranked || rank === null || state.rank === null) {
      return false;
    }
    return compare(rank, state.rank) * (name === 'max_by' ? 1 : -1) >= 0;
  };
  return {
    create: () => ({ found: false, value: null, rank: null }),
    add(state, value, rank, memory) {
      if (
        (ranked && rank === null) ||
        (ignoreNulls && value === null) ||
        !replace(state, rank)
      ) {
        return;
      }
      if (memory) {
        memory.adjust(
          valueBytes(value) + valueBytes(rank) -
            valueBytes(state.value) - valueBytes(state.rank),
        );
      }
      state.found = true;
      state.value = value;
      state.rank = rank;
    },
    merge: (left, right) =>
      right.found && replace(left, right.rank) ? right : left,
    finish: ({ value }) => value,
  };
}

type Collection =
  | { items: SqlValue[]; seen?: Set<string> }
  | { left: Collection; right: Collection };

function listKernel(distinct: boolean): AggregateKernel<Collection> {
  return {
    create: () => ({
      items: [],
      ...(distinct && { seen: new Set<string>() }),
    }),
    add(state, value, _other, memory) {
      if (value === null || !('items' in state)) {
        return;
      }
      if (state.seen) {
        const key = keyPart(value);
        if (state.seen.has(key)) {
          return;
        }
        memory?.value(key, memoryEstimateBytes.hashEntryKey);
        state.seen.add(key);
      }
      memory?.value(value, memoryEstimateBytes.valueSlot);
      state.items.push(value);
    },
    merge(left, right) {
      if ('items' in left && !left.items.length) {
        return right;
      }
      if ('items' in right && !right.items.length) {
        return left;
      }
      return { left, right };
    },
    finish(state) {
      if ('items' in state) {
        return { kind: 'list', elements: state.items.slice() };
      }
      const elements: SqlValue[] = [];
      const seen = distinct ? new Set<string>() : undefined;
      const stack: Collection[] = [state];
      for (let chunk = stack.pop(); chunk; chunk = stack.pop()) {
        if ('left' in chunk) {
          stack.push(chunk.right, chunk.left);
          continue;
        }
        for (const value of chunk.items) {
          if (seen) {
            const key = keyPart(value);
            if (seen.has(key)) {
              continue;
            }
            seen.add(key);
          }
          elements.push(value);
        }
      }
      return { kind: 'list', elements };
    },
  };
}

const bitOperation = {
  bit_and: (a: bigint, b: bigint) => a & b,
  bit_or: (a: bigint, b: bigint) => a | b,
  bit_xor: (a: bigint, b: bigint) => a ^ b,
};

export function aggregateKernel(
  name: AggregateName,
  input: SqlType,
  ignoreNulls: boolean,
  decimalInput?: DecimalType,
): AggregateKernel<object> {
  switch (name) {
    case 'count':
    case 'count_if':
    case 'regr_count':
      return eraseAggregateState(countKernel(name));
    case 'sum':
    case 'avg':
      if (input === 'decimal') {
        return eraseAggregateState(decimalSumKernel(name, decimalInput));
      }
      if (input === 'integer' || input === 'bigint') {
        return eraseAggregateState(integerSumKernel(name === 'avg'));
      }
      return eraseAggregateState(sumKernel(name, input));
    case 'first':
    case 'last':
    case 'min_by':
    case 'max_by':
      return eraseAggregateState(choiceKernel(name, ignoreNulls));
    case 'collect_list':
    case 'collect_set':
      return eraseAggregateState(listKernel(name === 'collect_set'));
    case 'min':
      return eraseAggregateState(
        valueKernel<NonNull>(
          (a, b) => (compare(a, b) <= 0 ? a : b),
          (value) => value,
        ),
      );
    case 'max':
      return eraseAggregateState(
        valueKernel<NonNull>(
          (a, b) => (compare(a, b) >= 0 ? a : b),
          (value) => value,
        ),
      );
    case 'bool_and':
      return eraseAggregateState(
        valueKernel(
          (a, b) => a === true && b === true,
          (value) => truth(value) === true,
        ),
      );
    case 'bool_or':
      return eraseAggregateState(
        valueKernel(
          (a, b) => a === true || b === true,
          (value) => truth(value) === true,
        ),
      );
    case 'bit_and':
    case 'bit_or':
    case 'bit_xor':
      return eraseAggregateState(
        valueKernel(
          bitOperation[name],
          exactInteger,
          (value) =>
            value === null || input !== 'integer' ? value : Number(value),
        ),
      );
    default: {
      const dimensions = statisticsArity(name);
      if (!dimensions) {
        throw new SqlError('INTERNAL_ERROR', `Unknown aggregate: ${name}`);
      }
      return statisticsKernel(name, dimensions);
    }
  }
}
import { finishDecimalAggregate } from '../../values/values-arithmetic.ts';
import type { DecimalType } from '../../values/decimal-type.ts';
