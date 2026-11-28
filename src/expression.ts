import type { DataType, Expr, ExprCall, ExprRef, QName } from './sql/ast.ts';
import type { Column } from './source.ts';
import type { SqlRow, SqlType, SqlValue } from './values.ts';
import { arithmetic, compare, date, dateYear, decimal, decimalAtScale, equal, isDate, isDecimal, keyPart, sqlNumber, sqlString, truth } from './values.ts';

export interface ScopeColumn extends Column {
  readonly qualifier?: string;
  readonly namespace?: string;
}

export type Evaluate = (row: SqlRow) => SqlValue;

export const aggregateNames = new Set(['sum', 'avg', 'count', 'min', 'max']);

export function isAggregate(expression: Expr): expression is ExprCall {
  return expression.type === 'call' && aggregateNames.has(expression.function.name);
}

export function matchesQualifier(column: ScopeColumn, table?: QName): boolean {
  return !table || column.qualifier === table.name && (table.schema === undefined || column.namespace === table.schema);
}

export function columnIndex(columns: readonly ScopeColumn[], reference: ExprRef): number {
  const qualifier = reference.table?.name;
  let index = -1;
  for (let i = 0; i < columns.length; i++) {
    const column = columns[i];
    if (column.name !== reference.name || !matchesQualifier(column, reference.table)) continue;
    if (index !== -1) throw new Error(`Ambiguous column: ${reference.name}`);
    index = i;
  }
  if (index === -1) throw new Error('Unknown column: ' + [reference.table?.schema, qualifier, reference.name].filter(Boolean).join('.'));
  return index;
}

function numericType(left: SqlType, right: SqlType): SqlType {
  if (left === 'unknown') return right;
  if (right === 'unknown' || left === right) return left;
  const numerics: SqlType[] = ['integer', 'bigint', 'decimal', 'double'];
  const a = numerics.indexOf(left);
  const b = numerics.indexOf(right);
  return a < 0 || b < 0 ? 'unknown' : numerics[Math.max(a, b)];
}

export function expressionType(expression: Expr, columns: readonly ScopeColumn[]): SqlType {
  if (expression.type === 'ref') return columns[columnIndex(columns, expression)].type;
  if (expression.type === 'numeric') return 'decimal';
  if (expression.type === 'integer') return Number.isSafeInteger(Number(expression.value)) ? 'integer' : 'bigint';
  if (expression.type === 'extract') return 'integer';
  if (expression.type === 'boolean' || expression.type === 'ternary') return 'boolean';
  if (expression.type === 'string' || expression.type === 'substring') return 'string';
  if (expression.type === 'case') {
    const branches = expression.whens.map(({ value }) => expressionType(value, columns));
    if (expression.else) branches.push(expressionType(expression.else, columns));
    return branches.reduce(numericType, 'unknown');
  }
  if (expression.type === 'cast' && 'name' in expression.to) {
    switch (expression.to.name) {
      case 'date': return 'date';
      case 'int':
      case 'integer': return 'integer';
      case 'bigint': return 'bigint';
      case 'float':
      case 'double precision': return 'double';
      case 'decimal':
      case 'numeric': return 'decimal';
      case 'text':
      case 'varchar': return 'string';
    }
  }
  if (isAggregate(expression)) {
    const name = expression.function.name;
    if (name === 'count') return 'bigint';
    if (name === 'avg') return 'double';
    if (expression.args.length !== 1) return 'unknown';
    const input = expressionType(expression.args[0], columns);
    return name === 'sum' && input === 'integer' ? 'bigint' : input;
  }
  if (expression.type === 'binary') {
    if (expression.op === '/') return 'double';
    if (['+', '-', '*', '%'].includes(expression.op)) {
      return numericType(expressionType(expression.left, columns), expressionType(expression.right, columns));
    }
    if (['AND', 'OR', '=', '!=', '<', '<=', '>', '>=', 'IN', 'NOT IN', 'LIKE', 'NOT LIKE', 'ILIKE', 'NOT ILIKE'].includes(expression.op)) return 'boolean';
  }
  if (expression.type === 'unary') {
    return expression.op === '+' || expression.op === '-' ? expressionType(expression.operand, columns) : 'boolean';
  }
  return 'unknown';
}

export function expressionChildren(expression: Expr): readonly Expr[] {
  switch (expression.type) {
    case 'binary': return [expression.left, expression.right];
    case 'unary':
    case 'cast': return [expression.operand];
    case 'ternary': return [expression.value, expression.lo, expression.hi];
    case 'substring': return [expression.value, ...(expression.from ? [expression.from] : []), ...(expression.for ? [expression.for] : [])];
    case 'extract': return [expression.from];
    case 'case': return [
      ...(expression.value ? [expression.value] : []),
      ...expression.whens.flatMap(({ when, value }) => [when, value]),
      ...(expression.else ? [expression.else] : []),
    ];
    case 'call': return [...expression.args, ...(expression.filter ? [expression.filter] : [])];
    case 'list': return expression.expressions;
    default: return [];
  }
}

export interface ExpressionContext {
  readonly columns: readonly ScopeColumn[];
  readonly parameters: SqlRow;
  readonly computed?: ReadonlyMap<Expr, Evaluate>;
}

function logical(op: 'AND' | 'OR', left: Evaluate, right: Evaluate): Evaluate {
  return (row) => {
    const first = truth(left(row));
    if (op === 'AND' && first === false || op === 'OR' && first === true) return first;
    const second = truth(right(row));
    if (op === 'AND' && second === false || op === 'OR' && second === true) return second;
    return first === null || second === null ? null : second;
  };
}

function cast({ name, modifiers }: DataType, value: SqlValue): SqlValue {
  if (value === null) return null;
  switch (name) {
    case 'date': return isDate(value) ? value : date(sqlString(value));
    case 'decimal':
    case 'numeric': {
      const result = isDecimal(value) ? value : decimal(sqlString(value));
      if (!modifiers) return result;
      if (modifiers.length > 2) throw new Error('Expected DECIMAL(precision, scale)');
      return decimalAtScale(result, modifiers[0], modifiers[1] ?? 0, true);
    }
    case 'bigint': return BigInt(sqlString(value));
    case 'int':
    case 'integer': {
      const number = Number(sqlString(value));
      if (!Number.isSafeInteger(number)) throw new Error(`Invalid integer: ${sqlString(value)}`);
      return number;
    }
    case 'float':
    case 'double precision': {
      const number = Number(sqlString(value));
      if (Number.isNaN(number)) throw new Error(`Invalid floating point value: ${sqlString(value)}`);
      return number;
    }
    case 'text':
    case 'varchar': return sqlString(value);
    default: throw new Error(`Unsupported CAST type: ${name}`);
  }
}

function likePattern(pattern: string, ignoreCase: boolean): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^(?:${escaped.replaceAll('%', '.*').replaceAll('_', '.')})$`, ignoreCase ? 'isu' : 'su');
}

function membership(needle: SqlValue, values: readonly SqlValue[], negate: boolean): SqlValue {
  if (values.length === 0) return negate;
  if (needle === null) return null;
  let maybe = false;
  for (const value of values) {
    const match = equal(needle, value);
    if (match === true) return !negate;
    if (match === null) maybe = true;
  }
  return maybe ? null : negate;
}

export function compileExpression(expression: Expr, context: ExpressionContext): Evaluate {
  const computed = context.computed?.get(expression);
  if (computed) return computed;
  const compile = (expr: Expr) => compileExpression(expr, context);
  switch (expression.type) {
    case 'null': return () => null;
    case 'integer': {
      const number = Number(expression.value);
      const value = Number.isSafeInteger(number) ? number : BigInt(expression.value);
      return () => value;
    }
    case 'string':
    case 'boolean': return () => expression.value;
    case 'numeric': {
      const value = decimal(expression.value);
      return () => value;
    }
    case 'ref': {
      const index = columnIndex(context.columns, expression);
      return (row) => row[index];
    }
    case 'parameter': {
      const index = Number(expression.name.replace(/^\$/, '')) - 1;
      if (!Number.isSafeInteger(index) || index < 0 || index >= context.parameters.length) {
        throw new Error(`Missing SQL parameter ${expression.name}`);
      }
      return () => context.parameters[index];
    }
    case 'cast': {
      const operand = compile(expression.operand);
      const type = expression.to;
      if (expression.operand.type === 'string') {
        const value = cast(type, operand([]));
        return () => value;
      }
      return (row) => cast(type, operand(row));
    }
    case 'unary': {
      const value = compile(expression.operand);
      switch (expression.op) {
        case '+': return value;
        case '-': return (row) => arithmetic('-', 0, value(row));
        case 'NOT': return (row) => {
          const test = truth(value(row));
          return test === null ? null : !test;
        };
        case 'IS NULL': return (row) => value(row) === null;
        case 'IS NOT NULL': return (row) => value(row) !== null;
        case 'IS TRUE': return (row) => truth(value(row)) === true;
        case 'IS FALSE': return (row) => truth(value(row)) === false;
        case 'IS NOT TRUE': return (row) => truth(value(row)) !== true;
        case 'IS NOT FALSE': return (row) => truth(value(row)) !== false;
      }
    }
    case 'binary': {
      const left = compile(expression.left);
      const { op } = expression;
      if (op === 'IN' || op === 'NOT IN') {
        if (expression.right.type !== 'list') throw new Error('Expected a preplanned IN subquery or a value list');
        const expressions = expression.right.expressions;
        if (expressions.every((item) => ['string', 'integer', 'numeric', 'boolean', 'null'].includes(item.type))) {
          const values = expressions.map((item) => compile(item)([]));
          const keys = new Set(values.filter((value) => value !== null).map(keyPart));
          if (!values.length) return () => op === 'NOT IN';
          const includesNull = values.includes(null);
          return (row) => {
            const value = left(row);
            if (value === null) return null;
            if (keys.has(keyPart(value))) return op === 'IN';
            return includesNull ? null : op === 'NOT IN';
          };
        }
        const values = expressions.map(compile);
        return (row) => membership(left(row), values.map((value) => value(row)), op === 'NOT IN');
      }
      const right = compile(expression.right);
      if (op === 'AND' || op === 'OR') return logical(op, left, right);
      if (op === '+' || op === '-' || op === '*' || op === '/' || op === '%') {
        return (row) => arithmetic(op, left(row), right(row));
      }
      if (op === '=' || op === '!=' || op === '<' || op === '<=' || op === '>' || op === '>=') {
        return (row) => {
          const a = left(row);
          const b = right(row);
          if (a === null || b === null) return null;
          const comparison = compare(a, b);
          switch (op) {
            case '=': return comparison === 0;
            case '!=': return comparison !== 0;
            case '<': return comparison < 0;
            case '<=': return comparison <= 0;
            case '>': return comparison > 0;
            case '>=': return comparison >= 0;
          }
        };
      }
      if (op === 'LIKE' || op === 'NOT LIKE' || op === 'ILIKE' || op === 'NOT ILIKE') {
        const ignoreCase = op.endsWith('ILIKE');
        const negate = op.startsWith('NOT');
        const constant = expression.right.type === 'string' ? likePattern(expression.right.value, ignoreCase) : undefined;
        return (row) => {
          const value = left(row);
          const pattern = right(row);
          if (value === null || pattern === null) return null;
          if (typeof value !== 'string' || typeof pattern !== 'string') throw new Error('LIKE expects string operands');
          return (constant ?? likePattern(pattern, ignoreCase)).test(value) !== negate;
        };
      }
      throw new Error(`Unsupported binary operator: ${op}`);
    }
    case 'ternary': {
      const value = compile(expression.value);
      const lower = compile(expression.lo);
      const upper = compile(expression.hi);
      const negate = expression.op === 'NOT BETWEEN';
      return (row) => {
        const item = value(row);
        const low = lower(row);
        const high = upper(row);
        if (item === null) return null;
        if (low !== null && compare(item, low) < 0 || high !== null && compare(item, high) > 0) return negate;
        return low === null || high === null ? null : !negate;
      };
    }
    case 'case': {
      const base = expression.value ? compile(expression.value) : undefined;
      const choices = expression.whens.map(({ when, value }) => ({ when: compile(when), value: compile(value) }));
      const otherwise = expression.else ? compile(expression.else) : () => null;
      return (row) => {
        const key = base?.(row) ?? null;
        for (const { when, value } of choices) {
          const test = when(row);
          if ((base ? equal(key, test) : truth(test)) === true) return value(row);
        }
        return otherwise(row);
      };
    }
    case 'extract': {
      if (expression.field.name !== 'year') throw new Error(`Unsupported EXTRACT field: ${expression.field.name}`);
      const read = compile(expression.from);
      return (row) => {
        const value = read(row);
        if (value === null) return null;
        if (!isDate(value)) throw new Error('EXTRACT YEAR expects a date');
        return dateYear(value);
      };
    }
    case 'substring': {
      const read = compile(expression.value);
      const start = expression.from ? compile(expression.from) : () => 1;
      const length = expression.for ? compile(expression.for) : undefined;
      return (row) => {
        const value = read(row);
        const from = start(row);
        const count = length ? length(row) : undefined;
        if (value === null || from === null || count === null) return null;
        if (typeof value !== 'string') throw new Error('SUBSTRING expects a string');
        const offset = Math.trunc(sqlNumber(from));
        const first = Math.max(0, offset - 1);
        if (count === undefined) return value.slice(first);
        const size = Math.trunc(sqlNumber(count));
        if (size < 0) throw new Error('SUBSTRING length must be nonnegative');
        return value.slice(first, Math.max(first, offset - 1 + size));
      };
    }
    case 'call': {
      const name = expression.function.name;
      if (name === 'coalesce' && expression.args.length > 0) {
        const args = expression.args.map(compile);
        return (row) => {
          for (const evaluate of args) {
            const value = evaluate(row);
            if (value !== null) return value;
          }
          return null;
        };
      }
      throw new Error('Unsupported call in this expression: ' + name);
    }
    default: throw new Error(`Unsupported SQL expression: ${expression.type}`);
  }
}
