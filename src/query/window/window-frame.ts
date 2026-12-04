import { invalidArgument } from '../../shared/errors.ts';
import {
  compileExpression,
  expressionType,
} from '../../expression/expression.ts';
import type { ExpressionContext } from '../../expression/expression.ts';
import { compareKey } from '../../runtime/ordering.ts';
import type { OrderKey } from '../../runtime/ordering.ts';
import type { WindowBound, WindowSpecification } from '../../parser/ast.ts';
import {
  arithmetic,
  arithmeticType,
  checkComparable,
  compare,
  isDecimal,
  isInterval,
  valueType,
} from '../../values/values.ts';
import type { SqlRow, SqlType, SqlValue } from '../../values/values.ts';
import {
  interval,
  isCalendarInterval,
  makeCalendarInterval,
} from '../../values/interval.ts';
import type { SqlInterval } from '../../values/interval.ts';
import { requireValue } from '../../shared/require-value.ts';

type Bound = {
  type: WindowBound['type'];
  offset?: NonNullable<ReturnType<typeof numericOffset>> | SqlInterval;
  offsetType?: SqlType;
  resultType?: SqlType;
};
export type Frame = { unit: 'rows' | 'range'; start: Bound; end: Bound };
export type Position = { order: SqlRow };

function numericOffset(value: SqlValue) {
  if (
    typeof value === 'bigint' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    isDecimal(value)
  ) {
    return value;
  }
}

export function integer(
  value: SqlValue,
  name: string,
  minimum: number,
): number {
  if (typeof value !== 'number' && typeof value !== 'bigint') {
    throw invalidArgument(`${name} requires an integer`);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum) {
    throw invalidArgument(`${name} requires an integer >= ${minimum}`);
  }
  return number;
}

export function compileFrame(
  spec: WindowSpecification,
  order: readonly OrderKey[],
  context: ExpressionContext,
): Frame {
  if (!spec.frame) {
    return {
      unit: 'range',
      start: { type: 'unbounded-preceding' },
      end: { type: order.length ? 'current' : 'unbounded-following' },
    };
  }
  const { unit, start, end } = spec.frame;
  const compile = (bound: WindowBound): Bound => {
    if (!('offset' in bound)) {
      return bound;
    }
    const value = compileExpression(bound.offset, {
      ...context,
      columns: [],
    })([]);
    if (unit === 'rows') {
      return { type: bound.type, offset: integer(value, 'ROWS offset', 0) };
    }
    const offset = isInterval(value) ? value : numericOffset(value);
    if (
      order.length !== 1 ||
      offset === undefined ||
      (isInterval(offset)
        ? intervalSign(offset) < 0
        : compare(offset, 0) < 0)
    ) {
      throw invalidArgument(
        'A RANGE offset requires one ORDER BY key and a nonnegative ' +
          'number or interval',
      );
    }
    const orderExpression = requireValue(
      spec.orderBy?.[0],
      'Missing RANGE ORDER BY expression',
    );
    const keyType = expressionType(orderExpression.by, context);
    if (keyType === 'date' && !isInterval(offset)) {
      integer(offset, 'Date RANGE offset', 0);
    }
    const offsetType = expressionType(bound.offset, context);
    const resultType = arithmeticType('+', keyType, offsetType);
    checkComparable(keyType, resultType);
    return { type: bound.type, offset, offsetType, resultType };
  };
  const first = compile(start);
  const last = compile(end);
  const boundary = (bound: Bound, other: Bound) => {
    if (bound.offset === undefined) {
      if (other.offset === undefined || !isInterval(other.offset)) {
        return 0;
      }
      if (isCalendarInterval(other.offset)) {
        return makeCalendarInterval(0n, 0n, 0n);
      }
      return interval(0n, other.offset.type);
    }
    if (bound.type !== 'preceding') {
      return bound.offset;
    }
    let value: SqlValue;
    if (isInterval(bound.offset)) {
      if (isCalendarInterval(bound.offset)) {
        value = makeCalendarInterval(
          -bound.offset.months,
          -bound.offset.days,
          -bound.offset.microseconds,
        );
      } else {
        value = interval(-bound.offset.value, bound.offset.type);
      }
    } else {
      value = arithmetic(
        '-', 0, bound.offset, bound.offsetType ?? valueType(bound.offset),
      );
    }
    if (value === null) {
      throw invalidArgument('RANGE frame boundary cannot be null');
    }
    return value;
  };
  if (
    first.type === 'unbounded-following' ||
    last.type === 'unbounded-preceding' ||
    (first.type !== 'unbounded-preceding' &&
      last.type !== 'unbounded-following' &&
      compare(boundary(first, last), boundary(last, first)) > 0)
  ) {
    throw invalidArgument('Invalid window frame bounds');
  }
  return { unit, start: first, end: last };
}

function intervalSign(value: SqlInterval): number {
  if (isCalendarInterval(value)) {
    const component = value.months || value.days || value.microseconds;
    if (component < 0n) {return -1;}
    if (component > 0n) {return 1;}
    return 0;
  }
  if (value.value < 0n) {return -1;}
  if (value.value > 0n) {return 1;}
  return 0;
}

export function search(
  length: number,
  before: (index: number) => boolean,
): number {
  let start = 0;
  let end = length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (before(middle)) {
      start = middle + 1;
    } else {
      end = middle;
    }
  }
  return start;
}

export function frameEdge(
  unit: Frame['unit'],
  bound: Bound,
  start: boolean,
  position: number,
  peers: readonly [number, number],
  rows: readonly Position[],
  order: readonly OrderKey[],
): number {
  if (bound.type === 'unbounded-preceding') {
    return 0;
  }
  if (bound.type === 'unbounded-following') {
    return rows.length;
  }
  const before = bound.type === 'preceding';
  if (unit === 'rows') {
    const offset = Number(bound.offset ?? 0) * (before ? -1 : 1);
    return Math.min(
      rows.length,
      Math.max(0, position + offset + (start ? 0 : 1)),
    );
  }
  if (bound.type === 'current') {
    return peers[start ? 0 : 1];
  }
  const ordered = (index: number) => {
    const row = requireValue(rows[index], 'Missing window frame row');
    return requireValue(row.order[0], 'Missing window order value');
  };
  const value = ordered(position);
  if (value === null) {
    return peers[start ? 0 : 1];
  }
  const key = requireValue(order[0], 'Missing window ORDER BY key');
  const op = before === (key.direction === 1) ? '-' : '+';
  const offset = requireValue(bound.offset, 'Missing window frame offset');
  const target = arithmetic(
    op,
    value,
    offset,
    requireValue(bound.resultType, 'Missing window frame result type'),
  );
  return search(rows.length, (index) => {
    const result = compareKey(ordered(index), target, key);
    return start ? result < 0 : result <= 0;
  });
}
