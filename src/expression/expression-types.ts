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
} from '../query/aggregate/aggregate-functions.ts';
import {
  columnAccess,
  findColumnAccess,
  structField,
} from './expression-columns.ts';
import type { ExpressionContext, TypeOf } from './expression-context.ts';
import { parameter } from './expression-context.ts';
import { integralLiteral } from '../values/decimal-type.ts';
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

interface ExpressionInferenceCache {
  readonly types: WeakMap<Expr, SqlType>;
  readonly fieldTypes: WeakMap<Expr, IcebergFieldType | undefined>;
}

const expressionInferenceCaches =
  new WeakMap<ExpressionContext, ExpressionInferenceCache>();

function inferenceCache(context: ExpressionContext) {
  let cache = expressionInferenceCaches.get(context);
  if (!cache) {
    cache = {
      types: new WeakMap(),
      fieldTypes: new WeakMap(),
    };
    expressionInferenceCaches.set(context, cache);
  }
  return cache;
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

function nativeCallFieldType(
  expression: ExprCall,
  context: ExpressionContext,
): IcebergFieldType | undefined {
  if (
    expression.function.name === 'array' ||
    expression.function.name === 'sequence'
  ) {
    const argument = expression.args[0];
    if (!argument) {
      return;
    }
    const field = expressionFieldType(argument, context);
    const primitive: Partial<Record<SqlType, string>> = {
      integer: 'int', bigint: 'long', double: 'double', boolean: 'boolean',
      string: 'string', date: 'date', timestamp: 'timestamp',
      timestamptz: 'timestamptz',
    };
    const element = field ?? primitive[expressionType(argument, context)];
    return element
      ? {
        type: 'list',
        element,
        'element-required': expression.function.name === 'sequence',
      }
      : undefined;
  }
  if (expression.function.name === 'struct') {
    const fields = expression.args.map((argument, index) => {
      const type = expressionFieldType(argument, context);
      const primitive: Partial<Record<SqlType, string>> = {
        integer: 'int', bigint: 'long', double: 'double', boolean: 'boolean',
        string: 'string', date: 'date', timestamp: 'timestamp',
        timestamptz: 'timestamptz',
      };
      const fieldType = type ?? primitive[expressionType(argument, context)];
      return fieldType
        ? { name: `col${index + 1}`, type: fieldType }
        : undefined;
    });
    if (fields.some((field) => field === undefined)) {
      return;
    }
    return {
      type: 'struct',
      fields: fields as { name: string; type: IcebergFieldType }[],
    };
  }
  const jsonType = jsonFunctionFieldType(
    expression.function.name,
    expression.args.map((argument) =>
      argument.type === 'string' ? argument.value : undefined,
    ),
  );
  if (jsonType) {return jsonType;}
  const argument = expression.args[0];
  if (!argument) {return;}
  if (expression.function.name === 'reverse') {
    const field = expressionFieldType(argument, context);
    return icebergNestedType(field)?.type === 'list' ? field : undefined;
  }
  if (['split', 'regexp_extract_all'].includes(expression.function.name)) {
    return { type: 'list', element: 'string', 'element-required': true };
  }
  const name = aggregateName(expression.function.name);
  if (name && inputValueAggregate(name)) {
    return expressionFieldType(argument, context);
  }
  if (name && collectionAggregate(name)) {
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
    const element = expressionFieldType(argument, context) ?? primitives[type];
    if (element) {
      return { type: 'list', element, 'element-required': true };
    }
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

function callType(expression: ExprCall, typeOf: TypeOf): SqlType {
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
    const input =
      argument && !(argument.type === 'ref' && argument.name === '*')
        ? typeOf(argument)
        : 'unknown';
    return aggregateResult(aggregate, input);
  }
  if (!expression.over) {
    return scalarCall(
      name,
      expression.args.map(typeOf),
      undefined,
      undefined,
      expression.args.map((argument) =>
        argument.type === 'string' ? argument.value : undefined,
      ),
    )?.type ?? 'unknown';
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
  switch (op) {
    case '+':
    case '-':
    case '*':
    case '/':
    case '%':
      return true;
    default:
      return false;
  }
}

function unaryType(
  expression: Extract<Expr, { type: 'unary' }>,
  typeOf: TypeOf,
): SqlType {
  switch (expression.op) {
    case '+':
    case '-':
      return typeOf(expression.operand);
    case 'NOT':
    case 'IS NULL':
    case 'IS NOT NULL':
    case 'IS TRUE':
    case 'IS NOT TRUE':
    case 'IS FALSE':
    case 'IS NOT FALSE':
      return 'boolean';
  }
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

type SimpleExpression = Extract<
  Expr,
  {
    type:
      | 'numeric'
      | 'double'
      | 'interval'
      | 'integer'
      | 'parameter'
      | 'null'
      | 'list'
      | 'select'
      | 'with'
      | 'values'
      | 'set'
      | 'ordered'
      | 'extract'
      | 'boolean'
      | 'ternary'
      | 'string'
      | 'substring';
  }
>;

function isSimpleExpression(
  expression: Expr,
): expression is SimpleExpression {
  switch (expression.type) {
    case 'numeric':
    case 'double':
    case 'interval':
    case 'integer':
    case 'parameter':
    case 'null':
    case 'list':
    case 'select':
    case 'with':
    case 'values':
    case 'set':
    case 'ordered':
    case 'extract':
    case 'boolean':
    case 'ternary':
    case 'string':
    case 'substring':
      return true;
    default:
      return false;
  }
}

function simpleExpressionType(
  expression: SimpleExpression,
  context: ExpressionContext,
): SqlType {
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
  }
}

function computeExpressionType(
  expression: Expr,
  context: ExpressionContext,
): SqlType {
  const resolved = expressionTypeHint(expression, context);
  if (resolved) {
    return resolved;
  }
  if (isSimpleExpression(expression)) {
    return simpleExpressionType(expression, context);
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
      return callType(expression, typeOf);
    case 'binary':
      return binaryType(expression, typeOf);
    case 'unary':
      return unaryType(expression, typeOf);
  }
}

export function expressionType(
  expression: Expr,
  context: ExpressionContext,
): SqlType {
  const cache = inferenceCache(context).types;
  if (cache.has(expression)) {
    return cache.get(expression)!;
  }
  const type = computeExpressionType(expression, context);
  cache.set(expression, type);
  return type;
}
