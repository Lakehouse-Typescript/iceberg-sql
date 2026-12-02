import type { ExpressionContext } from '../../expression/expression.ts';
import type { Expr, ExprCall } from '../../parser/ast.ts';
import type { SqlRow } from '../../values/values.ts';
import {
  prepareAggregateCallSubqueries,
  prepareSubqueriesInExpressions,
  prepareWhereSubqueries,
} from '../subquery/subquery-evaluate.ts';
import type { PreparedSelect } from './select-planner.ts';
import type { SqlRows } from './select-stream.ts';

export async function* prepareWhereRows(
  input: SqlRows,
  expressions: readonly Expr[],
  context: ExpressionContext,
): AsyncGenerator<SqlRow, void, unknown> {
  for await (const row of input) {
    await prepareWhereSubqueries(expressions, row, context);
    yield row;
  }
}

export async function* prepareAggregateRows(
  input: SqlRows,
  keys: readonly Expr[],
  calls: readonly ExprCall[],
  context: ExpressionContext,
): AsyncGenerator<SqlRow, void, unknown> {
  for await (const row of input) {
    await prepareSubqueriesInExpressions(keys, row, context);
    for (const call of calls) {
      await prepareAggregateCallSubqueries(call, row, context);
    }
    yield row;
  }
}

export async function* prepareWindowRows(
  input: SqlRows,
  windows: PreparedSelect['windowInputs'],
  context: ExpressionContext,
): AsyncGenerator<SqlRow, void, unknown> {
  for await (const row of input) {
    for (const { call, expressions } of windows) {
      await prepareSubqueriesInExpressions(expressions, row, context);
      if (call.function.name === 'lead' || call.function.name === 'lag') {
        await prepareSubqueriesInExpressions(
          call.args.slice(0, 2), row, context,
        );
      } else {
        await prepareAggregateCallSubqueries(call, row, context);
      }
    }
    yield row;
  }
}

export async function* prepareProjectionRows(
  input: SqlRows,
  expressions: readonly Expr[],
  context: ExpressionContext,
): AsyncGenerator<SqlRow, void, unknown> {
  for await (const row of input) {
    await prepareSubqueriesInExpressions(expressions, row, context);
    yield row;
  }
}
