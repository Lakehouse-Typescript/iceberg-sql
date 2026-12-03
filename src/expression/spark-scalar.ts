import { invalidArgument, SqlError } from '../shared/errors.ts';
import { arity, requireType, strict } from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';
import { requireValue } from '../shared/require-value.ts';
import { timestampText } from '../values/timestamp.ts';
import {
  interval,
  isCalendarInterval,
  isIntervalSqlType,
  isIntervalType,
  microsPerDay,
} from '../values/interval.ts';
import {
  maximumDecimalPrecision, maximumSigned64, minimumSigned64, signed32Bits,
  signed64LimitNumber,
} from '../values/constants.ts';
import {
  arithmetic,
  arithmeticType,
  castInteger,
  compare,
  decimal,
  equal,
  isInterval,
  isDecimal,
  isList,
  isTimestamp,
  power10,
  promoteValue,
  sqlNumber,
  sqlString,
} from '../values/values.ts';
import { castFloating } from '../values/values-string.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import type { DecimalType } from '../values/decimal-type.ts';
import { regexCall } from './spark-regex.ts';
import { stringCall } from './spark-string.ts';
import { sparkHashCall } from './spark-hash.ts';
import {
  dateValue,
  sparkDateScalar,
} from './spark-scalar-date.ts';

const maximumSequenceLength = 1_000_000;

const numeric = new Set<SqlType>([
  'integer',
  'bigint',
  'decimal',
  'double',
  'string',
  'unknown',
]);
const numericOrInterval = new Set<SqlType>([
  ...numeric,
  'calendar_interval',
  'interval year', 'interval year to month', 'interval month',
  'interval day', 'interval day to hour', 'interval day to minute',
  'interval day to second', 'interval hour', 'interval hour to minute',
  'interval hour to second', 'interval minute', 'interval minute to second',
  'interval second',
]);
const integer = new Set<SqlType>([
  'integer', 'bigint', 'string', 'unknown',
]);
function collectionCall(
  name: string,
  args: readonly SqlType[],
  argumentNames?: readonly string[],
): ScalarCall | undefined {
  if (name === 'array') {
    return {
      type: 'list',
      evaluate: (values) => ({ kind: 'list', elements: values }),
    };
  }
  if (name === 'struct') {
    return {
      type: 'struct',
      evaluate: (values) => ({
        kind: 'struct',
        fields: Object.fromEntries(
          values.map((value, index) => [
            argumentNames?.[index] ?? `col${index + 1}`,
            value,
          ]),
        ),
      }),
    };
  }
  if (name === 'array_contains') {
    arity(name, args, 2);
    requireType(name, args.slice(0, 1), new Set(['list', 'unknown']), 'array');
    return strict('boolean', ([array, sought]) => {
      const arrayValue = requireValue(array, 'Missing array argument');
      const soughtValue = requireValue(sought, 'Missing sought value');
      if (!isList(arrayValue)) {
        throw invalidArgument('ARRAY_CONTAINS expects an array');
      }
      let containsNull = false;
      for (const item of arrayValue.elements) {
        if (item === null) {
          containsNull = true;
        } else if (equal(item, soughtValue) === true) {
          return true;
        }
      }
      return containsNull ? null : false;
    });
  }
}

function floating(value: Exclude<SqlValue, null>): number {
  return typeof value === 'string' ? castFloating(value) : sqlNumber(value);
}

function scaleFloorOrCeil(
  value: Exclude<SqlValue, null>,
  ceil: boolean,
  places: number,
): SqlValue {
  const input = isDecimal(value) ? value : decimal(sqlString(value));
  if (places >= input.scale) {
    return input;
  }
  if (places < -maximumDecimalPrecision) {
    if (
      (ceil && input.coefficient > 0n) ||
      (!ceil && input.coefficient < 0n)
    ) {
      throw new SqlError(
        'NUMERIC_OUT_OF_RANGE',
        'Decimal exceeds target precision',
      );
    }
    return decimal(0n);
  }
  const unit = power10(input.scale - places);
  const remainder = input.coefficient % unit;
  let rounded = input.coefficient / unit;
  if (ceil && remainder > 0n) {
    rounded++;
  }
  if (!ceil && remainder < 0n) {
    rounded--;
  }
  return places < 0
    ? decimal(rounded * power10(-places))
    : decimal(rounded, places);
}

function floorOrCeil(
  value: Exclude<SqlValue, null>,
  ceil: boolean,
): SqlValue {
  if (isDecimal(value)) {
    const divisor = power10(value.scale);
    const remainder = value.coefficient % divisor;
    let adjustment = 0n;
    if (ceil && remainder > 0n) {
      adjustment = 1n;
    } else if (!ceil && remainder < 0n) {
      adjustment = -1n;
    }
    return decimal(value.coefficient / divisor + adjustment);
  }
  if (typeof value === 'bigint') {
    return value;
  }
  const result = (ceil ? Math.ceil : Math.floor)(floating(value));
  if (Number.isNaN(result)) {
    return 0n;
  }
  if (result >= signed64LimitNumber) {
    return maximumSigned64;
  }
  return result <= Number(minimumSigned64) ? minimumSigned64 : BigInt(result);
}

function pmodCall(args: readonly SqlType[]): ScalarCall {
  arity('pmod', args, 2);
  requireType('pmod', args, numeric, 'numeric');
  const leftType = requireValue(args[0], 'Missing first pmod type');
  const rightType = requireValue(args[1], 'Missing second pmod type');
  const type = arithmeticType('%', leftType, rightType);
  return strict(type, ([left, right]) => {
    const dividend = promoteValue(
      requireValue(left, 'Missing first pmod value'),
      type,
    );
    const divisor = promoteValue(
      requireValue(right, 'Missing second pmod value'),
      type,
    );
    const remainder = arithmetic('%', dividend, divisor, type) as Exclude<
      SqlValue,
      null
    >;
    if (compare(remainder, 0) >= 0) {
      return remainder;
    }
    return compare(divisor, 0) >= 0
      ? arithmetic('+', remainder, divisor, type)
      : arithmetic('-', remainder, divisor, type);
  });
}

function tryDivideCall(
  args: readonly SqlType[],
  resultDecimal?: DecimalType,
): ScalarCall {
  arity('try_divide', args, 2);
  requireType(
    'try_divide', args.slice(0, 1), numericOrInterval, 'numeric or interval',
  );
  requireType('try_divide', args.slice(1), numeric, 'numeric divisor');
  const leftType = requireValue(args[0], 'Missing dividend type');
  const inputRightType = requireValue(args[1], 'Missing divisor type');
  const rightType = inputRightType === 'string' ? 'double' : inputRightType;
  const type = arithmeticType('/', leftType, rightType);
  return strict(type, ([left, right]) => {
    const dividend = isIntervalType(leftType)
      ? requireValue(left, 'Missing dividend')
      : promoteValue(requireValue(left, 'Missing dividend'), type);
    const divisor = promoteValue(
      requireValue(right, 'Missing divisor'), rightType,
    );
    if (
      (isDecimal(divisor) && divisor.coefficient === 0n) ||
      divisor === 0 || divisor === 0n
    ) {
      return null;
    }
    return arithmetic('/', dividend, divisor, type, resultDecimal);
  });
}

function floorCeilCall(
  name: string,
  args: readonly SqlType[],
): ScalarCall {
  arity(name, args, 1, 2);
  requireType(name, args.slice(0, 1), numeric, 'numeric');
  if (args.length === 2) {
    requireType(name, args.slice(1), integer, 'integer');
    return strict('decimal', ([value, scale]) => {
      const places = requireValue(scale, 'Missing rounding scale');
      const position = Number(castInteger(places, signed32Bits));
      return scaleFloorOrCeil(
        requireValue(value, 'Missing rounding operand'),
        name !== 'floor',
        position,
      );
    });
  }
  return strict(
    args[0] === 'decimal' ? 'decimal' : 'bigint',
    ([value]) =>
      floorOrCeil(
        requireValue(value, 'Missing rounding operand'),
        name !== 'floor',
      ),
  );
}


function signCall(name: string, args: readonly SqlType[]): ScalarCall {
  arity(name, args, 1);
  requireType(name, args, numeric, 'numeric');
  const type = requireValue(args[0], `Missing ${name} type`);
  return strict(type === 'string' ? 'double' : type, ([value]) => {
    const input = requireValue(value, `Missing ${name} value`);
    if (typeof input === 'string') {
      return Math.sign(castFloating(input));
    }
    if (isDecimal(input)) {
      return decimal(BigInt(signedBigInt(input.coefficient)));
    }
    if (typeof input === 'bigint') {
      return BigInt(signedBigInt(input));
    }
    if (typeof input === 'number') {
      return Number.isNaN(input) ? input : Math.sign(input);
    }
    throw invalidArgument(`${name.toUpperCase()} expects a numeric value`);
  });
}

function isNanCall(args: readonly SqlType[]): ScalarCall {
  arity('isnan', args, 1);
  requireType('isnan', args, numeric, 'numeric');
  return strict('boolean', ([value]) => {
    const input = requireValue(value, 'Missing isnan argument');
    return Number.isNaN(
      typeof input === 'string' ? castFloating(input) : sqlNumber(input),
    );
  });
}

function sequenceEndpoint(
  value: Exclude<SqlValue, null>,
  type: SqlType,
  dateEndpoints: boolean,
): Exclude<SqlValue, null> {
  if (dateEndpoints) {
    return dateValue(value);
  }
  if (isTimestamp(value)) {
    return value;
  }
  return timestampText(sqlString(value), type === 'timestamptz');
}

function sequenceElementType(
  firstType: SqlType,
  lastType: SqlType,
  temporal: boolean,
): SqlType {
  if (!temporal) {
    return arithmeticType('+', firstType, lastType);
  }
  if (firstType === 'timestamptz' || lastType === 'timestamptz') {
    return 'timestamptz';
  }
  if (firstType === 'timestamp' || lastType === 'timestamp') {
    return 'timestamp';
  }
  return 'date';
}

function signedBigInt(value: bigint): number {
  return Math.sign(Number(value));
}

function sequenceStepDirection(step: Exclude<SqlValue, null>): number {
  if (!isInterval(step)) {
    return compare(step, 0);
  }
  if (!isCalendarInterval(step)) {
    return signedBigInt(step.value);
  }
  return signedBigInt(step.months || step.days || step.microseconds);
}

function defaultSequenceStep(
  temporal: boolean,
  start: Exclude<SqlValue, null>,
  direction: number,
): Exclude<SqlValue, null> {
  if (temporal) {
    return interval(BigInt(direction) * microsPerDay, 'interval day');
  }
  return typeof start === 'bigint' ? BigInt(direction) : direction;
}

function sequenceRows(
  start: Exclude<SqlValue, null>,
  stop: Exclude<SqlValue, null>,
  step: Exclude<SqlValue, null>,
  resultType: SqlType,
  direction: number,
): SqlValue[] {
  const elements: SqlValue[] = [];
  let current = start;
  while (
    direction > 0
      ? compare(current, stop) <= 0
      : compare(current, stop) >= 0
  ) {
    if (elements.length >= maximumSequenceLength) {
      throw invalidArgument(
        `SEQUENCE exceeds ${maximumSequenceLength} elements`,
      );
    }
    elements.push(current);
    const next = arithmetic('+', current, step, resultType);
    if (next === null || compare(next, current) === 0) {
      throw invalidArgument('SEQUENCE step does not advance the value');
    }
    current = next;
  }
  return elements;
}

function evaluateSequence(
  values: readonly SqlValue[],
  args: readonly SqlType[],
  firstType: SqlType,
  lastType: SqlType,
  temporal: boolean,
  elementType: SqlType,
): SqlValue {
  const [firstValue, lastValue, stepValue] = values;
  if (firstValue === null || lastValue === null || stepValue === null) {
    return null;
  }
  const first = requireValue(firstValue, 'Missing sequence start');
  const last = requireValue(lastValue, 'Missing sequence end');
  let rawStart: Exclude<SqlValue, null> = first;
  let rawStop: Exclude<SqlValue, null> = last;
  if (temporal) {
    const dateEndpoints = firstType === 'date' && lastType === 'date';
    rawStart = sequenceEndpoint(first, firstType, dateEndpoints);
    rawStop = sequenceEndpoint(last, lastType, dateEndpoints);
  }
  const start = promoteValue(rawStart, elementType);
  const stop = promoteValue(rawStop, elementType);
  const ordering = compare(start, stop);
  const direction = ordering <= 0 ? 1 : -1;
  const step = stepValue === undefined
    ? defaultSequenceStep(temporal, start, direction)
    : requireValue(stepValue, 'Missing sequence step');
  const stepDirection = sequenceStepDirection(step);
  if (stepDirection === 0) {
    throw invalidArgument('SEQUENCE step cannot be zero');
  }
  if ((ordering < 0 && stepDirection < 0) ||
    (ordering > 0 && stepDirection > 0)) {
    throw invalidArgument('SEQUENCE step must move toward the end value');
  }
  let stepType: SqlType;
  if (stepValue === undefined) {
    stepType = temporal ? 'interval day' : firstType;
  } else {
    stepType = requireValue(args[2], 'Missing sequence step type');
  }
  const resultType = arithmeticType('+', elementType, stepType);
  return { kind: 'list', elements: sequenceRows(
    start, stop, step, resultType, direction,
  ) };
}

function sequenceCall(args: readonly SqlType[]): ScalarCall {
  arity('sequence', args, 2, 3);
  const firstType = requireValue(args[0], 'Missing sequence start type');
  const lastType = requireValue(args[1], 'Missing sequence end type');
  const temporalTypes = new Set<SqlType>(['date', 'timestamp', 'timestamptz']);
  const sequenceNumericTypes = new Set<SqlType>([
    'integer', 'bigint', 'decimal', 'double', 'unknown',
  ]);
  const temporal = temporalTypes.has(firstType) || temporalTypes.has(lastType);
  if (temporal) {
    requireType(
      'sequence', args.slice(0, 2), temporalTypes,
      'date or timestamp endpoints',
    );
    if (args.length === 3 && !isIntervalSqlType(args[2]!)) {
      throw invalidArgument('SEQUENCE temporal step must be an interval');
    }
  } else {
    requireType(
      'sequence', args.slice(0, 2), sequenceNumericTypes, 'numeric endpoints',
    );
    if (args.length === 3) {
      requireType(
        'sequence', args.slice(2), sequenceNumericTypes, 'numeric step',
      );
    }
  }
  const elementType = sequenceElementType(firstType, lastType, temporal);
  return {
    type: 'list',
    evaluate: (values) => evaluateSequence(
      values, args, firstType, lastType, temporal, elementType,
    ),
  };
}

export function sparkScalar(
  name: string,
  args: readonly SqlType[],
  maxStringLength?: number,
  floatArguments?: readonly boolean[],
  decimalResultType?: DecimalType,
  argumentNames?: readonly string[],
): ScalarCall | undefined {
  const hash = sparkHashCall(name, args);
  if (hash) {
    return hash;
  }
  const collection = collectionCall(name, args, argumentNames);
  if (collection) {
    return collection;
  }
  const dateCall = sparkDateScalar(name, args);
  if (dateCall) {
    return dateCall;
  }
  switch (name) {
    case 'pmod':
      return pmodCall(args);
    case 'try_divide':
      return tryDivideCall(args, decimalResultType);
    case 'floor':
    case 'ceil':
    case 'ceiling':
      return floorCeilCall(name, args);
    case 'pow':
    case 'power':
      arity(name, args, 2);
      requireType(name, args, numeric, 'numeric');
      return strict('double', ([x, y]) =>
        Math.pow(
          floating(requireValue(x, 'Missing base')),
          floating(requireValue(y, 'Missing exponent')),
        ),
      );
    case 'sign':
    case 'signum':
      return signCall(name, args);
    case 'isnan':
      return isNanCall(args);
    case 'sequence':
      return sequenceCall(args);
    default:
      return stringCall(name, args, maxStringLength, floatArguments) ??
        regexCall(name, args, maxStringLength, floatArguments);
  }
}
