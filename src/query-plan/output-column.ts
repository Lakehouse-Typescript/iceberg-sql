import {
  compileExpression,
  decimalExpressionType,
  expressionFieldType,
  expressionType,
  isConstant,
} from '../expression/expression.ts';
import { valueChoices } from '../expression/expression-float.ts';
import type { ExpressionContext } from '../expression/expression.ts';
import { isInvalidValueError } from '../shared/errors.ts';
import { icebergNestedType } from '../iceberg/scan/read-values.ts';
import type { EngineColumn, IcebergFieldType } from '../table-source/source.ts';
import type { Expr } from '../parser/ast.ts';
import { isTimestamp } from '../values/values.ts';
import { isTimestampType } from '../values/temporal-types.ts';
import {
  microsecondPrecision, nanosecondsPerMicrosecond,
} from '../values/constants.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import { icebergSpatialType } from '../values/spatial.ts';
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
    isTimestampType(type) &&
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
  if ((type === 'geometry' || type === 'geography') && !native) {
    return spatialStorageType(expr, context, type);
  }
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
    if (physical || isTimestampType(type)) {
      return physical;
    }
  }
  if (expr.type === 'parameter') {
    return literalStorageType(type, [compileExpression(expr, context)([])]);
  }
  if (
    isTimestampType(type) &&
    expr.type === 'binary' &&
    (expr.op === '+' || expr.op === '-')
  ) {
    return timestampArithmeticStorageType(expr, context, type);
  }
  return choiceStorageType(expr, context, type);
}

function spatialStorageType(
  expr: Expr,
  context: ExpressionContext,
  type: 'geometry' | 'geography',
): string | undefined {
  if (expr.type !== 'call') {
    return;
  }
  const name = expr.function.name;
  if (name === 'st_geogfromwkb') {
    return icebergSpatialType('geography', 4326);
  }
  if (name !== 'st_geomfromwkb' && name !== 'st_setsrid') {
    return;
  }
  const srid = expr.args[1];
  if (!srid) {
    return name === 'st_geomfromwkb' ? icebergSpatialType(type, 0) : undefined;
  }
  if (!isConstant(srid, context)) {
    return;
  }
  const value = compileExpression(srid, context)([]);
  if (typeof value === 'number' || typeof value === 'bigint') {
    return icebergSpatialType(type, Number(value));
  }
}

function choiceStorageType(
  expr: Expr,
  context: ExpressionContext,
  type: SqlType,
): string | undefined {
  if (!isTimestampType(type)) {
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
  if (isTimestampType(type)) {
    if (modifiers) {
      return (modifiers[0] ?? 0) > microsecondPrecision
        ? type + '_ns'
        : type;
    }
    if (expr.operand.type === 'string') {
      try {
        return literalStorageType(type, [compileExpression(expr, context)([])]);
      } catch (error) {
        if (!isInvalidValueError(error)) {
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
    if (!isTimestampType(operandType)) {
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
