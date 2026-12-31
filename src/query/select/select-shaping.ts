import { invalidArgument, SqlError } from '../../shared/errors.ts';
import type {
  Expr, ExprRef, SelectedColumn, WindowBound,
} from '../../parser/ast.ts';
import {
  columnAccess,
  compileExpression,
  expressionChildren,
  expressionKey,
  findColumnAccess,
  isAggregate,
  matchesQualifier,
} from '../../expression/expression.ts';
import type {
  ExpressionContext, ScopeColumn,
} from '../../expression/expression.ts';
import type { Relation } from '../../query-plan/plan.ts';
import { sqlNumber } from '../../values/values.ts';
import { groupingIndicator } from '../aggregate/grouping.ts';
import { requireValue } from '../../shared/require-value.ts';
import { identifierKey, sameIdentifier } from '../../parser/identifiers.ts';
import { uniqueMatch } from '../../shared/unique-match.ts';

const maxInferredRowNumberBound = 1_024;

export interface ExpandedSelectedColumn extends SelectedColumn {
  readonly sourceSlot?: number | undefined;
}

export function expandColumns(
  items: readonly SelectedColumn[] | null | undefined,
  columns: readonly ScopeColumn[],
): ExpandedSelectedColumn[] {
  return (items ?? []).flatMap((item) => {
    const { expr } = item;
    if (expr.type !== 'ref' || expr.name !== '*') {
      return [item];
    }
    return columns.flatMap((column, sourceSlot) => {
      if (column.hidden || !matchesQualifier(column, expr.table)) {
        return [];
      }
      const reference: ExprRef = {
        type: 'ref',
        name: column.name,
        ...(column.qualifier
          ? {
              table: {
                name: column.qualifier,
                schema: column.namespace,
              },
            }
          : {}),
      };
      return [{ expr: reference, sourceSlot }];
    });
  });
}

export function selectedName({ expr, alias }: SelectedColumn): string {
  if (alias) {
    return alias.name;
  }
  if (expr.type === 'ref') {
    return expr.name;
  }
  if (expr.type === 'field') {
    return expr.name;
  }
  if (expr.type === 'call') {
    const name = expr.function.name;
    const [arg] = expr.args;
    if (expr.args.length === 1 && arg?.type === 'ref') {
      if (name === 'count' && arg.name === '*') {
        return 'count_star()';
      }
      const reference = arg.table
        ? `${arg.table.name}.${arg.name}`
        : arg.name;
      const distinct = expr.distinct === 'distinct' ? 'DISTINCT ' : '';
      return `${name}(${distinct}${reference})`;
    }
    return name;
  }
  if (expr.type === 'extract') {
    return 'extract';
  }
  if (expr.type === 'substring') {
    return 'substring';
  }
  return '?column?';
}

// ORDER BY resolves projected names first, including those inherited
// from a qualified column. Keep all positions for ordinal references.
export function orderingColumns(
  items: readonly ExpandedSelectedColumn[],
  columns: readonly ScopeColumn[],
): readonly SelectedColumn[] {
  const seen = new Map<string, ExpandedSelectedColumn>();
  const duplicates = new Set<string>();
  const projected = items.map((item) => {
    const { expr, alias } = item;
    const name = alias?.name ?? (expr.type === 'ref' ? expr.name : undefined);
    if (name === undefined) {
      return item;
    }
    const key = identifierKey(name);
    const previous = seen.get(key);
    if (previous) {
      if (!alias && !previous.alias && sameAttribute(previous, item, columns)) {
        return item;
      }
      duplicates.add(key);
    }
    seen.set(key, item);
    return alias ? item : { ...item, alias: { name } };
  });
  if (!duplicates.size) {
    return projected;
  }
  // For duplicate outputs Spark retries against the input. A USING
  // join, for example, has one visible key and two qualified copies.
  const fallback = new Set<string>();
  for (const column of columns) {
    const key = identifierKey(column.name);
    if (!column.qualifiedOnly && duplicates.has(key)) {
      fallback.add(key);
    }
  }
  return projected.map((item) =>
    item.alias && fallback.has(identifierKey(item.alias.name))
      ? { expr: item.expr }
      : item,
  );
}

function sameAttribute(
  a: ExpandedSelectedColumn,
  b: ExpandedSelectedColumn,
  columns: readonly ScopeColumn[],
): boolean {
  if (a.sourceSlot !== undefined && b.sourceSlot !== undefined) {
    return a.sourceSlot === b.sourceSlot;
  }
  return expressionKey(a.expr, columns) === expressionKey(b.expr, columns);
}

export function aliasExpression(
  expression: Expr,
  items: readonly SelectedColumn[],
): Expr {
  if (expression.type === 'integer' && !expression.bigint) {
    const index = Number(expression.value);
    if (!Number.isSafeInteger(index) || index < 1 || index > items.length) {
      throw invalidArgument(
        'SELECT position is out of range: ' + expression.value,
      );
    }
    return requireValue(items[index - 1], 'Expected a select item').expr;
  }
  if (expression.type === 'ref' && !expression.table) {
    return aliasReference(expression, items) ?? expression;
  }
  return mapExpression(expression, (child) =>
    resolveAliasReferences(child, items),
  );
}

export function groupingAliasExpression(
  expression: Expr,
  items: readonly SelectedColumn[],
  columns: readonly ScopeColumn[],
): Expr {
  if (expression.type === 'integer') {
    return aliasExpression(expression, items);
  }
  const resolve = (value: Expr): Expr => {
    if (value.type === 'ref' && !value.table) {
      if (columns.some(({ name }) => sameIdentifier(name, value.name))) {
        return value;
      }
      return aliasReference(value, items) ?? value;
    }
    return mapExpression(value, resolve);
  };
  return resolve(expression);
}

export function resolveAliasReferences(
  expression: Expr,
  items: readonly SelectedColumn[],
): Expr {
  return resolveAliases(expression, items);
}

export function resolveHavingAliasReferences(
  expression: Expr,
  items: readonly SelectedColumn[],
): Expr {
  return resolveAliases(expression, items, true);
}

function resolveAliases(
  expression: Expr,
  items: readonly SelectedColumn[],
  skipAggregates = false,
): Expr {
  if (!hasAliasReference(expression, items, skipAggregates)) {
    return expression;
  }
  if (expression.type === 'ref' && !expression.table) {
    return requireValue(
      aliasReference(expression, items), 'Missing selected alias',
    );
  }
  return mapExpression(expression, (child) =>
    resolveAliases(child, items, skipAggregates),
  );
}

function hasAliasReference(
  expression: Expr,
  items: readonly SelectedColumn[],
  skipAggregates = false,
): boolean {
  if (skipAggregates && isAggregate(expression)) {
    return false;
  }
  if (expression.type === 'ref' && !expression.table) {
    return items.some(({ alias }) =>
      sameIdentifier(alias?.name, expression.name),
    );
  }
  return expressionChildren(expression).some((child) =>
    hasAliasReference(child, items, skipAggregates),
  );
}

function aliasReference(
  expression: ExprRef,
  items: readonly SelectedColumn[],
): Expr | undefined {
  const match = uniqueMatch(
    items,
    ({ alias }) => sameIdentifier(alias?.name, expression.name),
    () => new SqlError(
      'AMBIGUOUS_COLUMN',
      `Ambiguous column: ${expression.name}`,
    ),
  );
  return match?.expr;
}

function mapExpression(
  expression: Expr,
  map: (child: Expr) => Expr,
): Expr {
  switch (expression.type) {
    case 'binary':
      return {
        ...expression,
        left: map(expression.left),
        right: map(expression.right),
        ...(expression.escape && { escape: map(expression.escape) }),
      };
    case 'subscript':
      return {
        ...expression,
        value: map(expression.value),
        index: map(expression.index),
      };
    case 'field':
      return { ...expression, value: map(expression.value) };
    case 'unary':
    case 'cast':
      return { ...expression, operand: map(expression.operand) };
    case 'ternary':
      return {
        ...expression,
        value: map(expression.value),
        lo: map(expression.lo),
        hi: map(expression.hi),
      };
    case 'substring':
      return {
        ...expression,
        value: map(expression.value),
        ...(expression.from && { from: map(expression.from) }),
        ...(expression.for && { for: map(expression.for) }),
      };
    case 'extract':
      return { ...expression, from: map(expression.from) };
    case 'case':
      return {
        ...expression,
        ...(expression.value && { value: map(expression.value) }),
        whens: expression.whens.map(({ when, value }) => ({
          when: map(when),
          value: map(value),
        })),
        ...(expression.else && { else: map(expression.else) }),
      };
    case 'call':
      return {
        ...expression,
        args: expression.args.map(map),
        ...(expression.withinGroup && {
          withinGroup: expression.withinGroup.map((item) => ({
            ...item,
            by: map(item.by),
          })),
        }),
        ...(expression.filter && { filter: map(expression.filter) }),
        ...(expression.over && {
          over: {
            ...expression.over,
            ...(expression.over.partitionBy && {
              partitionBy: expression.over.partitionBy.map(map),
            }),
            ...(expression.over.orderBy && {
              orderBy: expression.over.orderBy.map((item) => ({
                ...item,
                by: map(item.by),
              })),
            }),
            ...(expression.over.frame && {
              frame: {
                ...expression.over.frame,
                start: mapWindowBound(expression.over.frame.start, map),
                end: mapWindowBound(expression.over.frame.end, map),
              },
            }),
          },
        }),
      };
    case 'list':
      return { ...expression, expressions: expression.expressions.map(map) };
    default:
      return expression;
  }
}

function mapWindowBound(
  bound: WindowBound,
  map: (child: Expr) => Expr,
): WindowBound {
  return 'offset' in bound ? { ...bound, offset: map(bound.offset) } : bound;
}

export function validateGrouping(
  expression: Expr,
  grouping: ReadonlyMap<string, number>,
  context: ExpressionContext,
): void {
  if (isAggregate(expression) || groupingIndicator(expression)) {
    return;
  }
  if (grouping.has(expressionKey(expression, context.columns))) {
    return;
  }
  if (expression.type === 'ref') {
    if (
      expression.dateFallback &&
      !findColumnAccess(context.columns, expression)
    ) {
      return;
    }
    throw invalidArgument(
      `Column ${expression.name} must appear in GROUP BY or be aggregated`,
    );
  }
  const outer = context.subqueries?.get(expression)?.outerExpressions ?? [];
  const countAll =
    expression.type === 'call' &&
    expression.over &&
    expression.function.name === 'count' &&
    expression.args.length === 1 &&
    expression.args[0]?.type === 'ref' &&
    expression.args[0].name === '*';
  for (const child of [...outer, ...expressionChildren(expression)]) {
    if (countAll && child === expression.args[0]) {
      continue;
    }
    validateGrouping(child, grouping, context);
  }
}

export function rowNumberLimit(
  source: Relation,
  residual: readonly Expr[],
): number | undefined {
  const [filter] = residual;
  if (
    !source.rowNumber ||
    residual.length !== 1 ||
    filter?.type !== 'binary' ||
    (filter.op !== '<' && filter.op !== '<=' && filter.op !== '=') ||
    filter.left.type !== 'ref' ||
    filter.right.type !== 'integer'
  ) {
    return;
  }
  const { index, path } = columnAccess(source.columns, filter.left);
  if (path.length || index !== source.rowNumber.slot) {
    return;
  }
  const maximum = Number(filter.right.value) - Number(filter.op === '<');
  if (
    Number.isSafeInteger(maximum) &&
    maximum > 0 &&
    maximum <= maxInferredRowNumberBound
  ) {
    return maximum;
  }
}

export function queryBound(
  expression: Expr | null | undefined,
  context: ExpressionContext,
  fallback: number,
): number {
  if (!expression) {
    return fallback;
  }
  const value = compileExpression(expression, { ...context, columns: [] })(
    [],
  );
  if (value === null) {
    throw invalidArgument('LIMIT and OFFSET must not be NULL');
  }
  const amount = sqlNumber(value);
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw invalidArgument('LIMIT and OFFSET must be nonnegative safe integers');
  }
  return amount;
}

export function estimatePageRows(
  rows: number | undefined,
  limit: number,
  offset: number,
): number | undefined {
  if (rows === undefined) {
    return limit === Infinity ? undefined : limit;
  }
  return Math.min(limit, Math.max(0, rows - offset));
}
