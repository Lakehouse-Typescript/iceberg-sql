import { invalidArgument } from '../../shared/errors.ts';
import type { Expr, SelectFromStatement } from '../../parser/ast.ts';
import {
  collectAggregates, prepareAggregation,
} from '../aggregate/aggregate.ts';
import {
  columnAccess,
  compileExpression,
  compilePredicate,
  expressionKey,
  readColumn,
  windowExpressions,
} from '../../expression/expression.ts';
import { findColumnAccess } from '../../expression/expression-columns.ts';
import type {
  ExpressionContext, ScopeColumn, SubqueryExpression,
} from '../../expression/expression.ts';
import type { PlanStep, ReadCount, Relation } from '../../query-plan/plan.ts';
import { orderCapacity, orderKeys } from '../../runtime/ordering.ts';
import {
  prepareWindows, windowCalls, windowsByName,
} from '../window/window.ts';
import type { WindowCall } from '../window/window-operation.ts';
import type { SqlRow } from '../../values/values.ts';
import { outputColumn } from '../../query-plan/output-column.ts';
import { bindGroupingOutputs, groupingPlan } from '../aggregate/grouping.ts';
import type { TopNPartitionInput } from './top-n-partition.ts';
import {
  expandColumns,
  selectedName,
  aliasExpression,
  groupingAliasExpression,
  validateGrouping,
  rowNumberLimit,
  queryBound,
  resolveHavingAliasReferences,
} from './select-shaping.ts';
import { bindWhere } from './select-stream.ts';
import { hasSubqueryExpression } from '../subquery/subquery-evaluate.ts';

const maxPartitionedTopNCapacity = 4_096;

function windowInputs(
  calls: readonly WindowCall[],
  resolve: ReturnType<typeof windowsByName>,
) {
  return calls.map((call) => {
    const resolved = resolve(call.over);
    return {
      call,
      expressions: [
        ...(resolved.partitionBy ?? []),
        ...(resolved.orderBy ?? []).map(({ by }) => by),
      ],
    };
  });
}

export interface SelectInput {
  readonly source: Relation;
  readonly residual: readonly Expr[];
  readonly wholeWherePushed?: true | undefined;
  readonly countRows?: ReadCount | undefined;
}

function validateDistinctOrder(
  distinct: boolean,
  items: readonly { readonly expr: Expr }[],
  orderItems: readonly { readonly by: Expr }[],
  columns: readonly ScopeColumn[],
): void {
  if (!distinct || !orderItems.length) {
    return;
  }
  const selected = new Set(
    items.map(({ expr }) => expressionKey(expr, columns)),
  );
  if (
    orderItems.some(({ by }) =>
      !selected.has(expressionKey(by, columns)),
    )
  ) {
    throw invalidArgument(
      'ORDER BY expressions must appear in the SELECT list ' +
        'when DISTINCT is used',
    );
  }
}

function prepareInput(
  statement: SelectFromStatement,
  source: Relation,
  residual: readonly Expr[],
  parameters: SqlRow,
  subqueries: ReadonlyMap<Expr, SubqueryExpression>,
  maxStringLength: number,
) {
  const items = expandColumns(statement.columns, source.columns);
  const groupingExpression = (expression: Expr) => {
    return groupingAliasExpression(expression, items, source.columns);
  };
  const grouping = groupingPlan(
    statement.groupBy,
    source.columns,
    groupingExpression,
  );
  const context: ExpressionContext = {
    columns: source.columns,
    parameters,
    maxStringLength,
    subqueries,
    useDistinctStatistics:
      !statement.where &&
      source.plan.operator === 'Scan' &&
      grouping.keys.length === 0 &&
      grouping.sets === undefined,
  };
  const orderItems = (statement.orderBy ?? []).map((item) => ({
    ...item,
    by: aliasExpression(item.by, items),
  }));
  const havingExpression = statement.having
    ? resolveHavingAliasReferences(statement.having, items)
    : undefined;
  const distinct = statement.distinct === 'distinct';
  validateDistinctOrder(distinct, items, orderItems, source.columns);
  const resultExpressions = [
    ...items.map(({ expr }) => expr),
    ...orderItems.map(({ by }) => by),
  ];
  const windowOperations = windowCalls(resultExpressions);
  const resolveWindow = windowsByName(statement.windows);
  const inputs = windowInputs(windowOperations, resolveWindow);
  for (const { over } of windowOperations) {
    if (over.base) {
      resultExpressions.push(...windowExpressions(resolveWindow(over)));
    }
  }
  if (havingExpression) {
    resultExpressions.push(havingExpression);
  }
  const calls = collectAggregates(resultExpressions);
  const rawExpressions = [...residual, ...grouping.keys, ...calls];
  const sourceColumns = rawExpressions.some((expression) =>
    hasSubqueryExpression(expression, context),
  )
    ? undefined
    : source.columnBatches;
  const aggregation =
    statement.groupBy || calls.length || havingExpression
      ? prepareAggregation(
          grouping,
          calls,
          context,
          sourceColumns && {
            ...(source.exposesDecimalCoefficients !== undefined && {
              decimalCoefficients: source.exposesDecimalCoefficients,
            }),
          },
        )
      : undefined;
  if (aggregation) {
    resultExpressions.forEach((expression) =>
      validateGrouping(expression, grouping.positions, context),
    );
  }
  const aggregateContext =
    aggregation && grouping.sets
      ? bindGroupingOutputs(
          grouping,
          resultExpressions,
          aggregation.context,
          aggregation.groupingOffset,
          groupingExpression,
        )
      : (aggregation?.context ?? context);
  const windows = windowOperations.length
    ? prepareWindows(windowOperations, resolveWindow, aggregateContext)
    : undefined;
  const resultContext = windows?.context ?? aggregateContext;
  return {
    items,
    context,
    grouping,
    orderItems,
    havingExpression,
    distinct,
    windowOperations,
    windowInputs: inputs,
    calls,
    sourceColumns,
    aggregation,
    aggregateContext,
    windows,
    resultContext,
  };
}

export function prepareSelect(
  statement: SelectFromStatement,
  source: Relation,
  residual: readonly Expr[],
  parameters: SqlRow,
  subqueries: ReadonlyMap<Expr, SubqueryExpression>,
  maxStringLength: number,
) {
  const input = prepareInput(
    statement, source, residual, parameters, subqueries, maxStringLength,
  );
  const {
    items,
    context,
    orderItems,
    havingExpression,
    aggregation,
    aggregateContext,
    windows,
    resultContext,
  } = input;
  const predicate = bindWhere(residual, (term) =>
    compilePredicate(term, context),
  );
  const maximumInputRank = rowNumberLimit(source, residual);
  const having = havingExpression
    ? compilePredicate(havingExpression, aggregateContext)
    : undefined;
  const projections = items.map((item) => {
    const { expr } = item;
    if (item.sourceSlot !== undefined && !aggregation) {
      const slot = item.sourceSlot;
      return {
        evaluate: (row: SqlRow) => row[slot] ?? null,
        slot,
      };
    }
    if (
      !aggregation && !windows && expr.type === 'ref' &&
      !(expr.dateFallback &&
        !findColumnAccess(resultContext.columns, expr))
    ) {
      const access = columnAccess(resultContext.columns, expr);
      return {
        evaluate: readColumn(access),
        slot: access.path.length ? undefined : access.index,
      };
    }
    const evaluate = compileExpression(expr, resultContext);
    const isGroupingKey = aggregation && input.grouping.keys.some(
      (key) => expressionKey(key, context.columns) ===
        expressionKey(expr, context.columns),
    );
    return {
      evaluate: isGroupingKey
        ? (row: SqlRow) => {
          const value = evaluate(row);
          return typeof value === 'number' && Object.is(value, -0) ? 0 : value;
        }
        : evaluate,
      slot: undefined,
    };
  });
  const order = orderKeys(orderItems, resultContext);
  const orderSlots = orderItems.map(({ by }) =>
    items.findIndex(({ expr }) => by === expr),
  );
  const limit = queryBound(statement.limit?.limit, context, Infinity);
  const offset = queryBound(statement.limit?.offset, context, 0);
  const capacity = orderCapacity(limit, offset);
  const columns = items.map((item) => {
    const name = selectedName(item);
    const sourceColumn =
      item.sourceSlot === undefined
        ? undefined
        : source.columns[item.sourceSlot];
    if (!sourceColumn) {
      return outputColumn(name, item.expr, context);
    }
    const {
      type,
      nullable,
      hasWriteDefault,
      distinctValues,
      icebergType,
      icebergFieldType,
    } = sourceColumn;
    return {
      name,
      type,
      ...(nullable !== undefined && { nullable }),
      ...(hasWriteDefault && { hasWriteDefault }),
      ...(distinctValues !== undefined && { distinctValues }),
      ...(icebergType !== undefined && { icebergType }),
      ...(icebergFieldType !== undefined && { icebergFieldType }),
    };
  });
  return {
    ...input,
    predicate,
    maximumInputRank,
    having,
    projections,
    order,
    orderSlots,
    limit,
    offset,
    capacity,
    columns,
    statement,
    source,
    residual,
    parameters,
    subqueries,
  };
}
export type PreparedSelect = ReturnType<typeof prepareSelect>;

export function selectStages(selection: PreparedSelect, input: SelectInput) {
  const {
    statement,
    source,
    grouping,
    calls,
    aggregation,
    having,
    windows,
    windowOperations,
    columns,
    distinct,
    order,
    capacity,
    parameters,
    items,
    orderItems,
    orderSlots,
    predicate,
    subqueries,
    limit,
    offset,
  } = selection;
  const { wholeWherePushed } = input;
  let plan: PlanStep = source.plan;
  const wrap = (operator: string, detail?: string) =>
    (plan = { operator, detail, inputs: [plan] });
  const filterStep =
    statement.where &&
    wrap('Filter', wholeWherePushed ? 'scan predicate' : undefined);
  const levels = grouping.sets
    ? `, ${grouping.sets.count} grouping sets`
    : '';
  const aggregateDetail =
    `${grouping.keys.length} keys, ${calls.length}` +
    ` aggregate expressions${levels}`;
  const aggregateStep =
    aggregation && wrap('Aggregate', aggregateDetail);
  const havingStep = having && wrap('Having');
  const windowStep =
    windows && wrap('Window', `${windowOperations.length} window functions`);
  const projectStep = wrap(
    'Project',
    columns.map(({ name }) => name).join(', '),
  );
  const distinctStep = distinct && wrap('Distinct');
  const sortStep = order.length
    ? wrap(
        capacity === Infinity ? 'Sort' : 'TopN',
        capacity === Infinity ? undefined : `retain ${capacity}`,
      )
    : undefined;
  const boundedSort: TopNPartitionInput | undefined =
    sortStep &&
    capacity <= maxPartitionedTopNCapacity &&
    !aggregation &&
    !windows &&
    !distinct &&
    !predicate &&
    !subqueries.size
      ? {
          columns: source.columns,
          parameters,
          projections: items.map(({ expr }) => expr),
          orderItems,
          orderSlots,
          capacity,
        }
      : undefined;
  const partitionSort = source.runColumnPartitions ? boundedSort : undefined;
  const columnSort = Boolean(source.columnBatches && boundedSort);
  const limitStep =
    limit !== Infinity || offset
      ? wrap('Limit', `${limit}, offset ${offset}`)
      : undefined;
  return {
    plan,
    filterStep,
    aggregateStep,
    havingStep,
    windowStep,
    projectStep,
    distinctStep,
    sortStep,
    partitionSort,
    columnSort,
    limitStep,
  };
}

export type SelectStages = ReturnType<typeof selectStages>;
