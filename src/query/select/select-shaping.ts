import { invalidArgument, SqlError } from '../../shared/errors.ts';
import type { Expr, ExprRef, SelectedColumn } from '../../parser/ast.ts';
import {
  columnAccess,
  compileExpression,
  expressionChildren,
  expressionKey,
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
import { sameIdentifier } from '../../parser/identifiers.ts';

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
    const qualifier = expr.table?.name;
    const matching = columns.filter((column) =>
      !column.hidden && matchesQualifier(column, expr.table),
    );
    if (!matching.length) {
      throw new SqlError(
        'COLUMN_NOT_FOUND',
        `No columns for wildcard${qualifier ? ` ${qualifier}.*` : ''}`,
      );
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
    const matches = items.filter(({ alias }) =>
      sameIdentifier(alias?.name, expression.name),
    );
    if (matches.length > 1) {
      throw new SqlError(
        'AMBIGUOUS_COLUMN',
        `Ambiguous column: ${expression.name}`,
      );
    }
    if (matches[0]) {
      return matches[0].expr;
    }
  }
  return expression;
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
    return fallback;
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
