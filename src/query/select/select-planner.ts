import { planSelect } from 'spark-typescript/execution';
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
import type { ReadCount, Relation } from '../../query-plan/plan.ts';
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
  orderingColumns,
  groupingAliasExpression,
  validateGrouping,
  rowNumberLimit,
  queryBound,
  resolveHavingAliasReferences,
} from './select-shaping.ts';
import { bindWhere } from './select-stream.ts';
import { hasSubqueryExpression } from '../subquery/subquery-evaluate.ts';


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

function distinctOrderSlots(
  distinct: boolean,
  items: readonly { readonly expr: Expr }[],
  orderItems: readonly { readonly by: Expr }[],
  columns: readonly ScopeColumn[],
) {
  if (!distinct || !orderItems.length) {return [];}
  const selected = new Map<string, number>();
  items.forEach(({ expr }, slot) => {
    const key = expressionKey(expr, columns);
    if (!selected.has(key)) {selected.set(key, slot);}
  });
  return orderItems.map(({ by }) => {
    const slot = selected.get(expressionKey(by, columns));
    if (slot === undefined) {
      throw invalidArgument(
        'ORDER BY expressions must appear in the SELECT list ' +
          'when DISTINCT is used',
      );
    }
    return slot;
  });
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
  const orderColumns = statement.orderBy?.length
    ? orderingColumns(items, source.columns)
    : items;
  const orderItems = (statement.orderBy ?? []).map((item) => ({
    ...item,
    by: aliasExpression(item.by, orderColumns),
  }));
  const havingExpression = statement.having
    ? resolveHavingAliasReferences(statement.having, items)
    : undefined;
  const distinct = statement.distinct === 'distinct';
  const distinctSlots = distinctOrderSlots(distinct,
    items, orderItems, source.columns);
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
    distinctSlots,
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

// A plain reference keeps the source key estimate even under a new name.
function projectedColumn(name: string, expr: Expr, context: ExpressionContext) {
  const output = outputColumn(name, expr, context);
  const access = expr.type === 'ref'
    ? findColumnAccess(context.columns, expr) : undefined;
  const distinct = access?.path.length === 0
    ? access.column.distinctValues : undefined;
  return distinct === undefined
    ? output : { ...output, distinctValues: distinct };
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
      return projectedColumn(name, item.expr, context);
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
  const stages = planSelect({
    source: source.plan,
    filter: Boolean(statement.where),
    pushed: Boolean(input.wholeWherePushed),
    aggregate: Boolean(aggregation),
    keyCount: grouping.keys.length,
    aggregateCount: calls.length,
    groupingSets: grouping.sets?.count,
    having: Boolean(having),
    windows: Boolean(windows),
    windowCount: windowOperations.length,
    columns: columns.map(({ name }) => name),
    distinct,
    ordered: order.length > 0,
    capacity,
    residual: Boolean(predicate),
    subqueries: subqueries.size > 0,
    partitions: Boolean(source.runColumnPartitions),
    columnar: Boolean(source.columnBatches),
    limit,
    offset,
  });
  const partitionSort: TopNPartitionInput | undefined = stages.partitionTopN
    ? {
        columns: source.columns,
        parameters,
        projections: items.map(({ expr }) => expr),
        orderItems,
        orderSlots,
        capacity,
      }
    : undefined;
  return { ...stages, partitionSort };
}

export type SelectStages = ReturnType<typeof selectStages>;
