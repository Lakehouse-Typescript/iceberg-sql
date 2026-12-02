import { compileExpression } from '../expression/expression.ts';
import {
  maximumSigned32, minimumSigned32, minimumSigned64, signed32Limit,
  signed64Limit, nanosecondsPerMicrosecond,
} from '../values/constants.ts';
import type { ScopeColumn } from '../expression/expression.ts';
import type { Expr } from '../parser/ast.ts';
import {
  arithmetic,
  castDate,
  decimal,
  decimalAtScale,
  formatDecimal,
  isDate,
  isDecimal,
  isInterval,
  isTimestamp,
  promoteValue,
} from '../values/values.ts';
import type { SqlRow, SqlValue } from '../values/values.ts';
import { isIntervalType } from '../values/interval.ts';

export type Comparison = 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte';
export type Literal = string | number | bigint | boolean;

export function literal(
  expression: Expr,
  parameters: SqlRow,
): SqlValue | undefined {
  switch (expression.type) {
    case 'boolean':
    case 'double':
    case 'integer':
    case 'interval':
    case 'null':
    case 'numeric':
    case 'parameter':
    case 'string':
      return compileExpression(expression, { columns: [], parameters })([]);
    case 'cast':
      if (
        (isIntervalType(expression.to.name) ||
          [
            'date',
            'timestamp',
            'timestamptz',
            'decimal',
            'numeric',
            'int',
            'integer',
            'bigint',
          ].includes(expression.to.name)) &&
        literal(expression.operand, parameters) !== undefined
      ) {
        return compileExpression(expression, { columns: [], parameters })([]);
      }
      return;
    case 'unary':
      if (
        (expression.op === '-' || expression.op === '+') &&
        ['integer', 'numeric', 'double', 'interval'].includes(
          expression.operand.type,
        )
      ) {
        return compileExpression(expression, { columns: [], parameters })([]);
      }
      return;
    case 'binary': {
      if (expression.op !== '+' && expression.op !== '-') {
        return;
      }
      const left = literal(expression.left, parameters),
        right = literal(expression.right, parameters);
      if (
        left === undefined ||
        right === undefined ||
        (!isInterval(left) && !isInterval(right))
      ) {
        return;
      }
      return arithmetic(expression.op, left, right);
    }
  }
}

export function comparable(
  column: ScopeColumn,
  value: SqlValue,
  op: Comparison,
): Literal | undefined {
  switch (column.type) {
    case 'string':
      return column.icebergType !== 'uuid' &&
        typeof value === 'string' &&
        !/[\uD800-\uDFFF]/u.test(value)
        ? value
        : undefined;
    case 'boolean':
      return (op === 'eq' || op === 'neq') && typeof value === 'boolean'
        ? value
        : undefined;
    case 'date':
      if (typeof value === 'string') {
        value = castDate(value);
      }
      return isDate(value) &&
        value.day >= minimumSigned32 &&
        value.day <= maximumSigned32
        ? value.day
        : undefined;
    case 'integer':
    case 'bigint':
      return integerBound(value, column.type === 'integer');
    case 'double':
      return typeof value === 'number' && Number.isFinite(value)
        ? value
        : undefined;
    case 'decimal':
      return decimalBound(value, column.icebergType);
    case 'timestamp':
    case 'timestamptz':
      if (typeof value === 'string') {
        value = promoteValue(value, column.type);
      }
      return timestampBound(
        value,
        column.icebergType,
        column.type === 'timestamptz',
      );
  }
}

function integerBound(
  value: SqlValue,
  narrow: boolean,
): number | bigint | undefined {
  if (isDecimal(value)) {
    const factor = 10n ** BigInt(value.scale);
    if (value.coefficient % factor) {
      return;
    }
    value = value.coefficient / factor;
  }
  if (
    typeof value !== 'bigint' &&
    !(typeof value === 'number' && Number.isSafeInteger(value))
  ) {
    return;
  }
  const integer = BigInt(value);
  const limit = narrow ? signed32Limit : signed64Limit;
  if (integer < -limit || integer >= limit) {
    return;
  }
  return narrow ? Number(integer) : integer;
}

function decimalBound(
  value: SqlValue,
  storageType: string | undefined,
): string | undefined {
  const shape = /^decimal\((\d+),\s*(\d+)\)$/.exec(storageType ?? '');
  if (
    !shape ||
    (!isDecimal(value) &&
      typeof value !== 'bigint' &&
      !(typeof value === 'number' && Number.isSafeInteger(value)))
  ) {
    return;
  }
  try {
    const number = isDecimal(value) ? value : decimal(BigInt(value));
    return formatDecimal(
      decimalAtScale(number, Number(shape[1]), Number(shape[2])),
    );
  } catch {
    return;
  }
}

function timestampBound(
  value: SqlValue,
  storageType: string | undefined,
  withTimeZone: boolean,
): bigint | undefined {
  if (
    !storageType ||
    !isTimestamp(value) ||
    value.withTimeZone !== withTimeZone
  ) {
    return;
  }
  const divisor = storageType.endsWith('_ns')
    ? 1n
    : nanosecondsPerMicrosecond;
  const units = value.epochNanoseconds / divisor;
  return value.epochNanoseconds % divisor ||
    units < minimumSigned64 ||
    units >= signed64Limit
    ? undefined
    : units;
}
