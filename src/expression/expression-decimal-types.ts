import {
  defaultDecimalPrecision,
  fallbackDecimalScale,
  maximumDecimalPrecision,
  maximumTimestampPrecision,
  microsecondPrecision,
} from '../values/constants.ts';
import { invalidArgument } from '../shared/errors.ts';
import type { Expr, ExprCall } from '../parser/ast.ts';
import type { SqlValue } from '../values/values.ts';
import {
  decimal, exactInteger, isDecimal, valueType,
} from '../values/values.ts';
import {
  aggregateName,
  inputValueAggregate,
} from '../query/aggregate/aggregate-functions.ts';
import type { AggregateName } from '../query/aggregate/aggregate-functions.ts';
import type { ExpressionContext } from './expression-context.ts';
import type { IcebergFieldType } from '../table-source/source.ts';
import { parameter } from './expression-context.ts';
import { isConstant } from './expression-tree.ts';
import {
  caseBranches,
  conditionalArguments,
  expressionFieldType,
  expressionType,
  isArithmeticOperator,
} from './expression-types.ts';
import {
  decimalAggregateType,
  decimalArithmeticType,
  decimalLiteral,
  decimalRoundType,
  decimalType,
  decimalValueType,
  floatingDecimalType,
  integralDecimalType,
  mergeDecimalTypes,
} from '../values/decimal-type.ts';
import type { DecimalType } from '../values/decimal-type.ts';
import { isIntervalSqlType } from '../values/interval.ts';

type EvaluateConstant = (expression: Expr) => SqlValue;

function isIntegralLiteral(expression: Expr): boolean {
  return expression.type === 'integer' ||
    (expression.type === 'unary' &&
      (expression.op === '+' || expression.op === '-') &&
      isIntegralLiteral(expression.operand));
}

function decimalChoices(
  expressions: readonly Expr[],
  context: ExpressionContext,
  evaluateConstant: EvaluateConstant,
  preserveIntegralWidths = false,
): DecimalType | undefined {
  let result: DecimalType | undefined;
  for (const expression of expressions) {
    const type = expressionType(expression, context);
    if (type === 'unknown') {
      continue;
    }
    const next = type === 'decimal' ||
      (!preserveIntegralWidths && isIntegralLiteral(expression))
        ? inferDecimalType(expression, context, evaluateConstant)
        : integralDecimalType(type);
    if (!next) {
      return;
    }
    result = result ? mergeDecimalTypes(result, next) : next;
  }
  return result;
}

function decimalExtractType(
  expression: Extract<Expr, { type: 'extract' }>,
  context: ExpressionContext,
): DecimalType | undefined {
  if (expression.field.name !== 'second') {
    return;
  }
  return isIntervalSqlType(expressionType(expression.from, context))
    ? { precision: 8, scale: microsecondPrecision }
    : { precision: 11, scale: maximumTimestampPrecision };
}

export function inferDecimalType(
  expression: Expr,
  context: ExpressionContext,
  evaluateConstant: EvaluateConstant,
): DecimalType | undefined {
  switch (expression.type) {
    case 'integer':
    case 'numeric':
      return decimalValueType(decimalLiteral(expression.value));
    case 'parameter': {
      const value = parameter(expression.name, context.parameters);
      if (isDecimal(value)) {
        return decimalValueType(value);
      }
      const type = valueType(value);
      return type === 'integer' || type === 'bigint'
        ? decimalValueType(decimal(exactInteger(value)))
        : integralDecimalType(type);
    }
    case 'cast': {
      if (
        expression.to.name !== 'decimal' &&
        expression.to.name !== 'numeric'
      ) {
        break;
      }
      const [precision = defaultDecimalPrecision, scale = 0] =
        expression.to.modifiers ?? [];
      return { precision, scale };
    }
    case 'binary': {
      const { op } = expression;
      if (
        isArithmeticOperator(op) &&
        expressionType(expression, context) === 'decimal'
      ) {
        const left = inferDecimalType(
          expression.left, context, evaluateConstant,
        );
        const right = inferDecimalType(
          expression.right, context, evaluateConstant,
        );
        return left && right
          ? decimalArithmeticType(op, left, right)
          : undefined;
      }
      break;
    }
    case 'unary':
      if (expression.op === '+' || expression.op === '-') {
        return inferDecimalType(expression.operand, context, evaluateConstant);
      }
      break;
    case 'call':
      return decimalCallType(expression, context, evaluateConstant);
    case 'case':
      return decimalChoices(
        caseBranches(expression), context, evaluateConstant, true,
      );
    case 'extract': {
      const extracted = decimalExtractType(expression, context);
      if (extracted) {
        return extracted;
      }
      break;
    }
  }
  return defaultDecimalType(expression, context);
}

function decimalRoundCallType(
  expression: ExprCall,
  argument: Expr,
  context: ExpressionContext,
  evaluateConstant: EvaluateConstant,
): DecimalType | undefined {
  const label = expression.function.name;
  const scale = expression.args[1];
  const type = expressionType(argument, context);
  let input = inferDecimalType(argument, context, evaluateConstant);
  if (scale && label !== 'round' && type !== 'decimal') {
    input = type === 'double'
      ? floatingDecimalType(
          expressionFieldType(argument, context) === 'float',
        )
      : integralDecimalType(type) ?? {
          precision: maximumDecimalPrecision,
          scale: fallbackDecimalScale,
        };
  }
  if (!input) {
    return;
  }
  if (!scale) {
    return label !== 'round' && input.scale === 0
      ? input
      : decimalRoundType(input, 0);
  }
  if (!isConstant(scale, context)) {
    throw invalidArgument(`${label.toUpperCase()} scale must be constant`);
  }
  const value = evaluateConstant(scale);
  return decimalRoundType(
    input,
    value === null ? 0 : Number(exactInteger(value)),
  );
}

function decimalAggregateCallType(
  expression: Expr,
  name: AggregateName,
  argument: Expr,
  context: ExpressionContext,
  evaluateConstant: EvaluateConstant,
): DecimalType | undefined {
  if (inputValueAggregate(name)) {
    return inferDecimalType(argument, context, evaluateConstant);
  }
  if (
    (name === 'sum' || name === 'avg') &&
    expressionType(argument, context) === 'decimal'
  ) {
    const input = inferDecimalType(argument, context, evaluateConstant);
    return input && decimalAggregateType(name, input);
  }
  return defaultDecimalType(expression, context);
}

const unhandledDecimalWindow = Symbol('unhandled decimal window');

function decimalWindowCallType(
  expression: ExprCall,
  context: ExpressionContext,
  evaluateConstant: EvaluateConstant,
): DecimalType | undefined | typeof unhandledDecimalWindow {
  const { name: label } = expression.function;
  const argument = expression.args[0];
  if (
    argument && ['lag', 'lead', 'nth_value'].includes(label) &&
    expressionType(expression, context) === 'decimal'
  ) {
    const choices = label === 'nth_value' || !expression.args[2]
      ? [argument]
      : [argument, expression.args[2]];
    return decimalChoices(choices, context, evaluateConstant, true);
  }
  return unhandledDecimalWindow;
}

function decimalCallType(
  expression: ExprCall,
  context: ExpressionContext,
  evaluateConstant: EvaluateConstant,
): DecimalType | undefined {
  const label = expression.function.name;
  const name = aggregateName(label);
  const argument = expression.args[0];
  const windowCall = decimalWindowCallType(
    expression, context, evaluateConstant,
  );
  if (windowCall !== unhandledDecimalWindow) {
    return windowCall;
  }
  const choices = conditionalArguments(expression) ??
    (label === 'greatest' || label === 'least'
      ? expression.args
      : undefined);
  if (choices) {
    return decimalChoices(
      choices,
      context,
      evaluateConstant,
      label === 'if' || label === 'greatest' || label === 'least',
    );
  }
  if (argument && (label === 'nullif' || label === 'abs')) {
    return inferDecimalType(argument, context, evaluateConstant);
  }
  if (
    argument && expression.args[1] &&
    ['pmod', 'try_divide'].includes(label) &&
    expressionType(expression, context) === 'decimal'
  ) {
    const left = inferDecimalType(argument, context, evaluateConstant);
    const right = inferDecimalType(
      expression.args[1], context, evaluateConstant,
    );
    return left && right
      ? decimalArithmeticType(label === 'pmod' ? '%' : '/', left, right)
      : undefined;
  }
  if (
    argument && ['round', 'floor', 'ceil', 'ceiling'].includes(label)
  ) {
    return decimalRoundCallType(
      expression, argument, context, evaluateConstant,
    );
  }
  if (name && argument) {
    return decimalAggregateCallType(
      expression, name, argument, context, evaluateConstant,
    );
  }
  return defaultDecimalType(expression, context);
}

function defaultDecimalType(
  expression: Expr,
  context: ExpressionContext,
): DecimalType | undefined {
  const type = expressionType(expression, context);
  if (type === 'decimal') {
    let field: IcebergFieldType | undefined;
    if (context.referenceFieldTypes?.has(expression)) {
      field = context.referenceFieldTypes.get(expression);
    } else if (!context.referenceTypes?.has(expression)) {
      field = expressionFieldType(expression, context);
    }
    return typeof field === 'string' ? decimalType(field) : undefined;
  }
  return integralDecimalType(type);
}
