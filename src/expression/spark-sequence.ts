import { invalidArgument } from '../shared/errors.ts';
import { requireValue } from '../shared/require-value.ts';
import { timestampText } from '../values/timestamp.ts';
import {
  interval,
  isCalendarInterval,
  isIntervalSqlType,
  microsPerDay,
} from '../values/interval.ts';
import {
  arithmetic,
  arithmeticType,
  compare,
  isInterval,
  isTimestamp,
  promoteValue,
  sqlString,
} from '../values/values.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import { arity, requireType } from './scalar-signature.ts';
import type { ScalarCall } from './scalar-signature.ts';
import { dateValue } from './spark-scalar-date.ts';

const maximumSequenceLength = 1_000_000;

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

export function sequenceCall(args: readonly SqlType[]): ScalarCall {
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
    if (args.length === 3 && !isIntervalSqlType(args[2] ?? 'unknown')) {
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
