import { floatFieldType } from './expression-float.ts';
import { invalidArgument, SqlError } from '../shared/errors.ts';
import type { Expr, ExprCall } from '../parser/ast.ts';
import {
  icebergColumn, icebergNestedType,
} from '../iceberg/scan/read-values.ts';
import type { IcebergFieldType } from '../table-source/source.ts';
import type { SqlType, SqlValue } from '../values/values.ts';
import {
  arithmeticType,
  comparisonCoercion,
  exactInteger,
  isDecimal,
  mergeTypes,
  valueType,
} from '../values/values.ts';
import { concatCall, scalarCall } from './scalar.ts';
import { castType } from './expression-cast.ts';
import { isIntervalType } from '../values/interval.ts';
import {
  aggregateName,
  aggregateResult,
  collectionAggregate,
  inputValueAggregate,
} from '../query/aggregate/aggregate-functions.ts';
import {
  columnAccess,
  findColumnAccess,
  structField,
} from './expression-columns.ts';
import type { ExpressionContext, TypeOf } from './expression-context.ts';
import { parameter } from './expression-context.ts';
import { isConstant } from './expression-tree.ts';
import {
  decimalAggregateType,
  decimalArithmeticType,
  decimalLiteral,
  decimalRoundType,
  decimalType,
  decimalValueType,
  floatingDecimalType,
  integralDecimalType,
  integralLiteral,
  mergeDecimalTypes,
} from '../values/decimal-type.ts';
import type { DecimalType } from '../values/decimal-type.ts';

type EvaluateConstant = (expression: Expr) => SqlValue;

export { expressionKey } from './expression-tree.ts';

export function expressionFieldType(
  expression: Expr,
  context: ExpressionContext,
): IcebergFieldType | undefined {
  return floatFieldType(
    expression,
    (operand) => expressionType(operand, context),
    (operand) => expressionFieldType(operand, context),
  ) ?? nativeFieldType(expression, context);
}

function nativeFieldType(
  expression: Expr,
  context: ExpressionContext,
): IcebergFieldType | undefined {
  const subquery = context.subqueries?.get(expression);
  if (subquery) {
    return subquery.fieldType;
  }
  if (expression.type === 'ref') {
    const { column } = columnAccess(context.columns, expression);
    return column.icebergFieldType ?? column.icebergType;
  }
  if (expression.type === 'subscript') {
    const type = expressionFieldType(expression.value, context);
    if (typeof type === 'object') {
      if ('element' in type) {
        return type.element;
      }
      if ('value' in type) {
        return type.value;
      }
    }
  }
  if (expression.type === 'field') {
    const value = icebergNestedType(
      expressionFieldType(expression.value, context),
    );
    if (value?.type === 'struct') {
      const field = structField(value, expression.name);
      if (!field) {
        throw new SqlError(
          'COLUMN_NOT_FOUND',
          `Unknown struct field: ${expression.name}`,
        );
      }
      return field.type;
    }
  }
  if (expression.type === 'call' && expression.args[0]) {
    if (expression.function.name === 'reverse') {
      const field = expressionFieldType(expression.args[0], context);
      return icebergNestedType(field)?.type === 'list' ? field : undefined;
    }
    if (
      ['split', 'regexp_extract_all'].includes(expression.function.name)
    ) {
      return { type: 'list', element: 'string', 'element-required': true };
    }
    const name = aggregateName(expression.function.name);
    if (name && inputValueAggregate(name)) {
      return expressionFieldType(expression.args[0], context);
    }
    if (name && collectionAggregate(name)) {
      const argument = expression.args[0];
      const type = expressionType(argument, context);
      const primitives: Partial<Record<SqlType, string>> = {
        integer: 'int',
        bigint: 'long',
        double: 'double',
        boolean: 'boolean',
        string: 'string',
        date: 'date',
        timestamp: 'timestamp',
        timestamptz: 'timestamptz',
      };
      const element =
        expressionFieldType(argument, context) ?? primitives[type];
      if (element) {
        return { type: 'list', element, 'element-required': true };
      }
    }
  }
}

function complexFieldType(
  expression: Extract<Expr, { type: 'subscript' | 'field' }>,
  context: ExpressionContext,
): SqlType {
  const source = expressionType(expression.value, context);
  if (expression.type === 'subscript') {
    if (source !== 'list' && source !== 'map' && source !== 'unknown') {
      throw invalidArgument('Subscripts require a list or map');
    }
    if (source === 'list') {
      const index = expressionType(expression.index, context);
      if (index !== 'integer' && index !== 'bigint' && index !== 'unknown') {
        throw invalidArgument('Array subscripts require an integer index');
      }
    }
  } else if (source !== 'struct' && source !== 'unknown') {
    throw invalidArgument('Field access requires a struct');
  }
  const type = expressionFieldType(expression, context);
  const name = expression.type === 'field' ? expression.name : '';
  return type ? icebergColumn({ name, type }).type : 'unknown';
}

function callType(expression: ExprCall, typeOf: TypeOf): SqlType {
  const name = expression.function.name;
  if (name === 'grouping') {
    return 'integer';
  }
  if (name === 'grouping_id') {
    return 'bigint';
  }
  if (
    name === 'coalesce' ||
    name === 'nvl' ||
    name === 'ifnull' ||
    name === 'if'
  ) {
    const choices =
      name === 'if' ? expression.args.slice(1) : expression.args;
    return conditionalType(choices.map(typeOf));
  }
  const aggregate = aggregateName(name);
  const [argument] = expression.args;
  if (aggregate) {
    const input =
      argument && !(argument.type === 'ref' && argument.name === '*')
        ? typeOf(argument)
        : 'unknown';
    return aggregateResult(aggregate, input);
  }
  if (!expression.over) {
    return scalarCall(name, expression.args.map(typeOf))?.type ?? 'unknown';
  }
  if (['row_number', 'rank', 'dense_rank', 'ntile'].includes(name)) {
    return 'integer';
  }
  if (['percent_rank', 'cume_dist'].includes(name)) {
    return 'double';
  }
  const input = argument ? typeOf(argument) : 'unknown';
  const fallback = expression.args[2];
  if ((name === 'lead' || name === 'lag') && fallback) {
    return mergeTypes(input, typeOf(fallback));
  }
  return input;
}

function binaryType(
  expression: Extract<Expr, { type: 'binary' }>,
  typeOf: TypeOf,
): SqlType {
  const { op, left, right } = expression;
  if (op === '||') {
    return concatCall([typeOf(left), typeOf(right)]).type;
  }
  if (op === '+' || op === '-' || op === '*' || op === '/' || op === '%') {
    return arithmeticType(op, typeOf(left), typeOf(right));
  }
  if (
    [
      'AND',
      'OR',
      '=',
      '!=',
      '<',
      '<=',
      '>',
      '>=',
      'IN',
      'NOT IN',
      'LIKE',
      'NOT LIKE',
      'ILIKE',
      'NOT ILIKE',
      'IS DISTINCT FROM',
      'IS NOT DISTINCT FROM',
    ].includes(op)
  ) {
    return 'boolean';
  }
  return 'unknown';
}

function caseType(
  expression: Extract<Expr, { type: 'case' }>,
  typeOf: TypeOf,
): SqlType {
  const branches = expression.whens.map(({ value }) => typeOf(value));
  if (expression.else) {
    branches.push(typeOf(expression.else));
  }
  return conditionalType(branches);
}

function conditionalType(types: readonly SqlType[]): SqlType {
  return comparisonCoercion(types) ?? types.reduce(mergeTypes, 'unknown');
}

function decimalChoices(
  expressions: readonly Expr[],
  context: ExpressionContext,
  evaluateConstant: EvaluateConstant,
): DecimalType | undefined {
  let result: DecimalType | undefined;
  for (const expression of expressions) {
    const type = expressionType(expression, context);
    if (type === 'unknown') {
      continue;
    }
    const next =
      type === 'decimal'
        ? inferDecimalType(expression, context, evaluateConstant)
        : integralDecimalType(type);
    if (!next) {
      return;
    }
    result = result ? mergeDecimalTypes(result, next) : next;
  }
  return result;
}

function unaryType(
  expression: Extract<Expr, { type: 'unary' }>,
  typeOf: TypeOf,
): SqlType {
  return expression.op === '+' || expression.op === '-'
    ? typeOf(expression.operand)
    : 'boolean';
}

function expressionTypeHint(
  expression: Expr,
  context: ExpressionContext,
): SqlType | undefined {
  return (
    context.subqueries?.get(expression)?.type ??
    context.referenceTypes?.get(expression)
  );
}

export function requireBooleanType(
  type: SqlType,
  allowString = false,
): void {
  if (
    type !== 'boolean' && type !== 'unknown' &&
    !(allowString && type === 'string')
  ) {
    throw invalidArgument(`Expected a boolean expression, received ${type}`);
  }
}

export function expressionType(
  expression: Expr,
  context: ExpressionContext,
): SqlType {
  const resolved = expressionTypeHint(expression, context);
  if (resolved) {
    return resolved;
  }
  const typeOf = (child: Expr) => expressionType(child, context);
  switch (expression.type) {
    case 'ref':
      if (
        expression.dateFallback &&
        !findColumnAccess(context.columns, expression)
      ) {
        return 'date';
      }
      return columnAccess(context.columns, expression).column.type;
    case 'subscript':
    case 'field':
      return complexFieldType(expression, context);
    case 'numeric':
      return 'decimal';
    case 'double':
      return 'double';
    case 'interval':
      return expression.intervalType;
    case 'integer':
      return expression.bigint
        ? 'bigint'
        : valueType(integralLiteral(expression.value));
    case 'parameter':
      return valueType(parameter(expression.name, context.parameters));
    case 'extract':
      return expression.field.name === 'second' ? 'decimal' : 'integer';
    case 'boolean':
    case 'ternary':
      return 'boolean';
    case 'string':
    case 'substring':
      return 'string';
    case 'case':
      return caseType(expression, typeOf);
    case 'cast':
      return castType(expression.to.name);
    case 'call':
      return callType(expression, typeOf);
    case 'binary':
      return binaryType(expression, typeOf);
    case 'unary':
      return unaryType(expression, typeOf);
    default:
      return 'unknown';
  }
}

function isDecimalOperator(op: string): op is '+' | '-' | '*' | '/' | '%' {
  return ['+', '-', '*', '/', '%'].includes(op);
}

export function inferDecimalType(
  expression: Expr,
  context: ExpressionContext,
  evaluateConstant: EvaluateConstant,
): DecimalType | undefined {
  switch (expression.type) {
    case 'integer':
    case 'numeric':
      return 'bigint' in expression
        ? integralDecimalType('bigint')
        : decimalValueType(decimalLiteral(expression.value));
    case 'parameter': {
      const value = parameter(expression.name, context.parameters);
      return isDecimal(value)
        ? decimalValueType(value)
        : integralDecimalType(valueType(value));
    }
    case 'cast': {
      if (castType(expression.to.name) !== 'decimal') {
        break;
      }
      const [precision = 10, scale = 0] = expression.to.modifiers ?? [];
      return { precision, scale };
    }
    case 'binary': {
      const { op } = expression;
      if (
        isDecimalOperator(op) &&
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
    case 'case': {
      const choices = expression.whens.map(({ value }) => value);
      if (expression.else) {
        choices.push(expression.else);
      }
      return decimalChoices(choices, context, evaluateConstant);
    }
    case 'extract':
      if (expression.field.name === 'second') {
        const interval = isIntervalType(
          expressionType(expression.from, context),
        );
        return { precision: 38, scale: interval ? 6 : 9 };
      }
      break;
  }
  return defaultDecimalType(expression, context);
}

function decimalCallType(
  expression: ExprCall,
  context: ExpressionContext,
  evaluateConstant: EvaluateConstant,
): DecimalType | undefined {
  const label = expression.function.name;
  const name = aggregateName(label);
  const argument = expression.args[0];
  if (
    ['coalesce', 'nvl', 'ifnull', 'greatest', 'least', 'if'].includes(label)
  ) {
    return decimalChoices(
      label === 'if' ? expression.args.slice(1) : expression.args,
      context,
      evaluateConstant,
    );
  }
  if (argument && label === 'abs') {
    return inferDecimalType(argument, context, evaluateConstant);
  }
  if (argument && ['round', 'floor', 'ceil', 'ceiling'].includes(label)) {
    const scale = expression.args[1];
    const type = expressionType(argument, context);
    let input = inferDecimalType(argument, context, evaluateConstant);
    if (scale && label !== 'round' && type !== 'decimal') {
      input = type === 'double'
        ? floatingDecimalType(
            expressionFieldType(argument, context) === 'float',
          )
        : integralDecimalType(type) ?? { precision: 38, scale: 18 };
    }
    if (!input) {
      return;
    }
    if (!scale) {
      return label !== 'round' && input.scale === 0
        ? input : decimalRoundType(input, 0);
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
  if (name && argument) {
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
  }
  return defaultDecimalType(expression, context);
}

function defaultDecimalType(
  expression: Expr,
  context: ExpressionContext,
): DecimalType | undefined {
  const type = expressionType(expression, context);
  if (type === 'decimal' && !context.referenceTypes?.has(expression)) {
    const field = expressionFieldType(expression, context);
    return typeof field === 'string' ? decimalType(field) : undefined;
  }
  return integralDecimalType(type);
}
