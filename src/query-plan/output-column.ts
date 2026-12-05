import {
  compileExpression,
  decimalExpressionType,
  expressionFieldType,
  expressionType,
} from '../expression/expression.ts';
import { valueChoices } from '../expression/expression-float.ts';
import type { ExpressionContext } from '../expression/expression.ts';
import { getSqlErrorCode } from '../shared/errors.ts';
import { icebergNestedType } from '../iceberg/scan/read-values.ts';
import type { EngineColumn, IcebergFieldType } from '../table-source/source.ts';
import type { Expr } from '../parser/ast.ts';
import { isTimestamp } from '../values/values.ts';
import {
  microsecondPrecision, nanosecondsPerMicrosecond,
} from '../values/constants.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import { decimalType, decimalTypeName } from '../values/decimal-type.ts';
import {
  aggregateName,
  collectionAggregate,
  inputValueAggregate,
} from '../query/aggregate/aggregate-functions.ts';

export function literalStorageType(
  type: SqlType,
  values: readonly SqlValue[],
): string | undefined {
  if (
    (type === 'timestamp' || type === 'timestamptz') &&
    values.some(
      (value) =>
        isTimestamp(value) &&
        value.epochNanoseconds % nanosecondsPerMicrosecond !== 0n,
    )
  ) {
    return type + '_ns';
  }
}

export function decimalScale(
  type: IcebergFieldType | undefined,
): number | undefined {
  return typeof type === 'string' ? decimalType(type)?.scale : undefined;
}

function storageType(
  expr: Expr,
  context: ExpressionContext,
  type: SqlType,
): IcebergFieldType | undefined {
  if (type === 'decimal') {
    const resolved = decimalExpressionType(expr, context);
    return resolved && decimalTypeName(resolved);
  }
  const native = expressionFieldType(expr, context);
  if (expr.type === 'call' && expr.args[0]) {
    const name = aggregateName(expr.function.name);
    if (name && (inputValueAggregate(name) || collectionAggregate(name))) {
      const argument = expr.args[0];
      const physical = storageType(
        argument,
        context,
        expressionType(argument, context),
      );
      if (physical) {
        return collectionAggregate(name)
          ? { type: 'list', element: physical, 'element-required': true }
          : physical;
      }
    }
  }
  if (native) {
    return native;
  }
  if (expr.type === 'cast') {
    const physical = castStorageType(expr, context, type);
    if (physical || type === 'timestamp' || type === 'timestamptz') {
      return physical;
    }
  }
  if (expr.type === 'parameter') {
    return literalStorageType(type, [compileExpression(expr, context)([])]);
  }
  if (
    (type === 'timestamp' || type === 'timestamptz') &&
    expr.type === 'binary' &&
    (expr.op === '+' || expr.op === '-')
  ) {
    return timestampArithmeticStorageType(expr, context, type);
  }
  return choiceStorageType(expr, context, type);
}

function choiceStorageType(
  expr: Expr,
  context: ExpressionContext,
  type: SqlType,
): string | undefined {
  if (type !== 'timestamp' && type !== 'timestamptz') {
    return;
  }
  const choices = valueChoices(expr);
  if (!choices) {
    return;
  }
  return timestampStorageType(choices, context, type);
}

function castStorageType(
  expr: Extract<Expr, { type: 'cast' }>,
  context: ExpressionContext,
  type: SqlType,
): IcebergFieldType | undefined {
  const { modifiers } = expr.to;
  if (type === 'timestamp' || type === 'timestamptz') {
    if (modifiers) {
      return (modifiers[0] ?? 0) > microsecondPrecision
        ? type + '_ns'
        : type;
    }
    if (expr.operand.type === 'string') {
      try {
        return literalStorageType(type, [compileExpression(expr, context)([])]);
      } catch (error) {
        const code = getSqlErrorCode(error);
        if (code !== 'INVALID_ARGUMENT' && code !== 'NUMERIC_OUT_OF_RANGE') {
          throw error;
        }
        return;
      }
    }
    const operandType = expressionType(expr.operand, context);
    const operand = storageType(expr.operand, context, operandType);
    return typeof operand === 'string' && operand.endsWith('_ns')
      ? type + '_ns'
      : undefined;
  }
}

function timestampArithmeticStorageType(
  expr: Extract<Expr, { type: 'binary' }>,
  context: ExpressionContext,
  type: 'timestamp' | 'timestamptz',
): string | undefined {
  return timestampStorageType([expr.left, expr.right], context, type);
}

function timestampStorageType(
  choices: readonly Expr[],
  context: ExpressionContext,
  type: 'timestamp' | 'timestamptz',
): string | undefined {
  for (const operand of choices) {
    const operandType = expressionType(operand, context);
    if (operandType !== 'timestamp' && operandType !== 'timestamptz') {
      continue;
    }
    const physical = storageType(operand, context, operandType);
    if (typeof physical === 'string' && physical.endsWith('_ns')) {
      return `${type}_ns`;
    }
  }
}

export function outputColumn(
  name: string,
  expression: Expr,
  context: ExpressionContext,
): EngineColumn {
  const type = expressionType(expression, context);
  const fieldType = storageType(expression, context, type);
  const nested = icebergNestedType(fieldType);
  if (nested) {
    return { name, type, icebergType: nested.type, icebergFieldType: nested };
  }
  return {
    name,
    type,
    ...(fieldType && {
      icebergType: typeof fieldType === 'string' ? fieldType : fieldType.type,
    }),
  };
}
