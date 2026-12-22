import { floatFieldType } from './expression-float.ts';
import { invalidArgument, SqlError } from '../shared/errors.ts';
import { calendarInterval, isIntervalType } from '../values/interval.ts';
import type { BinaryOp, Expr, ExprCall } from '../parser/ast.ts';
import {
  icebergColumn, icebergNestedType,
} from '../iceberg/scan/read-values.ts';
import type { IcebergFieldType } from '../table-source/source.ts';
import type { SqlType } from '../values/values.ts';
import {
  arithmeticType,
  mergeTypes,
  valueType,
} from '../values/values.ts';
import { concatCall, scalarCall } from './scalar.ts';
import { jsonFunctionFieldType } from './json-scalar.ts';
import { castType } from './expression-cast.ts';
import {
  aggregateName,
  aggregateResult,
  collectionAggregate,
  inputValueAggregate,
  type AggregateName,
} from '../query/aggregate/aggregate-functions.ts';
import {
  columnAccess,
  findColumnAccess,
  structField,
} from './expression-columns.ts';
import type { ExpressionContext, TypeOf } from './expression-context.ts';
import { parameter } from './expression-context.ts';
import { integralLiteral } from '../values/decimal-type.ts';
import { inferenceCache } from './expression-inference-cache.ts';
import {
  caseType,
  conditionalArguments,
  conditionalType,
} from './expression-conditional-types.ts';
export {
  caseBranches,
  conditionalArguments,
} from './expression-conditional-types.ts';

export { expressionKey } from './expression-tree.ts';

export function expressionOutputName(expression: Expr, index: number): string {
  if (expression.type === 'ref' || expression.type === 'field') {
    return expression.name;
  }
  return `col${index + 1}`;
}

export function expressionFieldType(
  expression: Expr,
  context: ExpressionContext,
): IcebergFieldType | undefined {
  const cache = inferenceCache(context).fieldTypes;
  if (cache.has(expression)) {
    return cache.get(expression);
  }
  const type = floatFieldType(
    expression,
    (operand) => expressionType(operand, context),
    (operand) => expressionFieldType(operand, context),
  ) ?? nativeFieldType(expression, context);
  cache.set(expression, type);
  return type;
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
    return boundReferenceFieldType(expression, context);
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
  if (expression.type === 'call') {
    return nativeCallFieldType(expression, context);
  }
}

const primitiveFieldTypes: Partial<Record<SqlType, string>> = {
  integer: 'int', bigint: 'long', double: 'double', boolean: 'boolean',
  string: 'string', date: 'date', timestamp: 'timestamp',
  timestamptz: 'timestamptz',
};

function nativePrimitiveFieldType(
  expression: Expr,
  context: ExpressionContext,
): IcebergFieldType | undefined {
  return expressionFieldType(expression, context) ??
    primitiveFieldTypes[expressionType(expression, context)];
}

function nativeArrayCallFieldType(
  expression: ExprCall,
  context: ExpressionContext,
): IcebergFieldType | undefined {
  const argument = expression.args[0];
  if (!argument) {return;}
  const element = nativePrimitiveFieldType(argument, context);
  return element
    ? {
      type: 'list',
      element,
      'element-required': expression.function.name === 'sequence',
    }
    : undefined;
}

function nativeStructCallFieldType(
  expression: ExprCall,
  context: ExpressionContext,
): IcebergFieldType | undefined {
  const fields: { name: string; type: IcebergFieldType }[] = [];
  for (const [index, argument] of expression.args.entries()) {
    const type = nativePrimitiveFieldType(argument, context);
    if (type === undefined) {return;}
    fields.push({ name: expressionOutputName(argument, index), type });
  }
  return { type: 'struct', fields };
}

function nativeNamedStructCallFieldType(
  expression: ExprCall,
  context: ExpressionContext,
): IcebergFieldType | undefined {
  if (expression.args.length < 2 || expression.args.length % 2 !== 0) {
    return;
  }
  const fields: { name: string; type: IcebergFieldType }[] = [];
  for (let index = 0; index < expression.args.length; index += 2) {
    const name = expression.args[index];
    const value = expression.args[index + 1];
    if (name?.type !== 'string' || !value) {return;}
    const type = nativePrimitiveFieldType(value, context);
    if (type === undefined) {return;}
    fields.push({ name: name.value, type });
  }
  return { type: 'struct', fields };
}

function nativeMapCallFieldType(
  expression: ExprCall,
  context: ExpressionContext,
): IcebergFieldType | undefined {
  if (expression.args.length === 0 || expression.args.length % 2 !== 0) {
    return;
  }
  const [keyExpression, valueExpression] = expression.args;
  if (!keyExpression || !valueExpression) {return;}
  const key = nativePrimitiveFieldType(keyExpression, context);
  const value = nativePrimitiveFieldType(valueExpression, context);
  if (!key || !value) {return;}
  return { type: 'map', key, value, 'value-required': false };
}

function nativeCallFieldType(
  expression: ExprCall,
  context: ExpressionContext,
): IcebergFieldType | undefined {
  if (expression.timestampFallback !== undefined) {return 'timestamptz';}
  const name = expression.function.name;
  if (name === 'array' || name === 'sequence') {
    return nativeArrayCallFieldType(expression, context);
  }
  if (name === 'struct') {
    return nativeStructCallFieldType(expression, context);
  }
  if (name === 'named_struct') {
    return nativeNamedStructCallFieldType(expression, context);
  }
  if (name === 'map') {
    return nativeMapCallFieldType(expression, context);
  }
  const jsonType = jsonFunctionFieldType(
    name,
    expression.args.map((argument) =>
      argument.type === 'string' ? argument.value : undefined,
    ),
  );
  if (jsonType) { return jsonType; }
  const argument = expression.args[0];
  if (!argument) {return;}
  if (name === 'array_remove') {
    return expressionFieldType(argument, context);
  }
  if (name === 'element_at' || name === 'try_element_at') {
    const collection = icebergNestedType(
      expressionFieldType(argument, context),
    );
    if (collection?.type === 'list') {return collection.element;}
    if (collection?.type === 'map') {return collection.value;}
  }
  if (name === 'reverse') {
    const field = expressionFieldType(argument, context);
    return icebergNestedType(field)?.type === 'list' ? field : undefined;
  }
  if (['split', 'regexp_extract_all'].includes(name)) {
    return { type: 'list', element: 'string', 'element-required': true };
  }
  const aggregate = aggregateName(name);
  if (aggregate && inputValueAggregate(aggregate)) {
    return expressionFieldType(argument, context);
  }
  if (aggregate && collectionAggregate(aggregate)) {
    const element = nativePrimitiveFieldType(argument, context);
    return element ? { type: 'list', element, 'element-required': true } :
      undefined;
  }
}

function boundReferenceFieldType(
  expression: Extract<Expr, { type: 'ref' }>,
  context: ExpressionContext,
): IcebergFieldType | undefined {
  const bound = context.referenceFieldTypes?.get(expression);
  if (bound !== undefined) {
    return bound;
  }
  if (
    expression.dateFallback &&
    !findColumnAccess(context.columns, expression)
  ) {
    return 'date';
  }
  const { column } = columnAccess(context.columns, expression);
  return column.icebergFieldType ?? column.icebergType;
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

function aggregateCallType(
  expression: ExprCall, aggregate: AggregateName, typeOf: TypeOf,
): SqlType {
  const ordered = expression.withinGroup?.[0]?.by;
  const argument = expression.args[0];
  const fraction = ordered ? argument : expression.args[1];
  const valueArgument = ordered ?? argument;
  if (['percentile_cont', 'percentile_disc', 'percentile_approx']
    .includes(aggregate) && fraction && typeOf(fraction) === 'list') {
    return 'list';
  }
  const input = valueArgument &&
      !(valueArgument.type === 'ref' && valueArgument.name === '*')
    ? typeOf(valueArgument) : 'unknown';
  return aggregateResult(aggregate, input);
}

function callType(
  expression: ExprCall, typeOf: TypeOf, context: ExpressionContext,
): SqlType {
  if (expression.timestampFallback !== undefined) { return 'timestamptz'; }
  const name = expression.function.name;
  if (name === 'grouping') {
    return 'integer';
  }
  if (name === 'grouping_id') {
    return 'bigint';
  }
  const choices = conditionalArguments(expression);
  if (choices) {
    return conditionalType(choices.map(typeOf));
  }
  const aggregate = aggregateName(name);
  const [argument] = expression.args;
  if (aggregate) {
    return aggregateCallType(expression, aggregate, typeOf);
  }
  if (!expression.over) {
    const scalar = scalarCall(
      name,
      expression.args.map(typeOf),
      undefined,
      undefined,
      expression.args.map((argument) =>
        argument.type === 'string' ? argument.value : undefined,
      ),
    );
    if (name === 'element_at' || name === 'try_element_at') {
      const field = nativeCallFieldType(expression, context);
      return field ? icebergColumn({ name: '', type: field }).type : 'unknown';
    }
    return scalar?.type ?? 'unknown';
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
  if (isArithmeticOperator(op)) {
    return arithmeticType(op, typeOf(left), typeOf(right));
  }
  if (op === 'DIV') {return divisionType(left, right, typeOf);}
  return 'boolean';
}

function divisionType(
  left: Expr,
  right: Expr,
  typeOf: TypeOf,
): SqlType {
  const integralTypes = new Set<SqlType>([
    'integer', 'bigint', 'decimal', 'unknown',
  ]);
  const leftType = typeOf(left);
  const rightType = typeOf(right);
  const intervals = isIntervalType(leftType) &&
    isIntervalType(rightType) &&
    calendarInterval(leftType) === calendarInterval(rightType);
  const unresolvedInterval =
    (isIntervalType(leftType) && rightType === 'unknown') ||
    (isIntervalType(rightType) && leftType === 'unknown');
  if (
    !(integralTypes.has(leftType) && integralTypes.has(rightType)) &&
    !intervals &&
    !unresolvedInterval
  ) {
    throw invalidArgument(
      'DIV expects integral, decimal, or compatible interval arguments',
    );
  }
  return 'bigint';
}

export function isArithmeticOperator(
  op: BinaryOp,
): op is '+' | '-' | '*' | '/' | '%' {
  return op === '+' || op === '-' || op === '*' || op === '/' || op === '%';
}

function unaryType(
  expression: Extract<Expr, { type: 'unary' }>,
  typeOf: TypeOf,
): SqlType {
  if (expression.op === '+' || expression.op === '-') {
    return typeOf(expression.operand);
  }
  return 'boolean';
}

function simpleExpressionType(
  expression: Expr,
  context: ExpressionContext,
): SqlType | undefined {
  switch (expression.type) {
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
    case 'null':
    case 'list':
    case 'select':
    case 'with':
    case 'values':
    case 'set':
    case 'ordered':
      return 'unknown';
    case 'extract':
      return expression.field.name === 'second' ||
          expression.field.name === 'epoch'
        ? 'decimal'
        : 'integer';
    case 'boolean':
    case 'ternary':
      return 'boolean';
    case 'string':
    case 'substring':
      return 'string';
    default:
      return;
  }
}

function computeExpressionType(
  expression: Expr,
  context: ExpressionContext,
): SqlType {
  const resolved = context.subqueries?.get(expression)?.type ??
    context.referenceTypes?.get(expression);
  if (resolved) {
    return resolved;
  }
  const simple = simpleExpressionType(expression, context);
  if (simple !== undefined) {
    return simple;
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
    case 'case':
      return caseType(expression, typeOf);
    case 'cast':
      return castType(expression.to.name);
    case 'call':
      return callType(expression, typeOf, context);
    case 'binary':
      return binaryType(expression, typeOf);
    case 'unary':
      return unaryType(expression, typeOf);
    default:
      throw new SqlError(
        'INTERNAL_ERROR', `Missing type for ${expression.type}`,
      );
  }
}

export function expressionType(
  expression: Expr,
  context: ExpressionContext,
): SqlType {
  const cache = inferenceCache(context).types;
  const known = cache.get(expression);
  if (known !== undefined) {
    return known;
  }
  const type = computeExpressionType(expression, context);
  cache.set(expression, type);
  return type;
}
