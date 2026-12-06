import type { ExpressionContext } from '../../expression/expression.ts';
import type { Expr, ExprCall } from '../../parser/ast.ts';
import type { SqlRow } from '../../values/values.ts';
import {
  prepareAggregateCallSubqueries,
  prepareSubqueriesInExpressions,
  prepareWhereSubqueries,
} from '../subquery/subquery-evaluate.ts';
import type { PreparedSelect } from './select-planner.ts';

type InputRows =
  | Iterable<SqlRow, unknown, unknown>
  | AsyncIterable<SqlRow, unknown, unknown>;

type PrepareRow = (row: SqlRow) => Promise<void>;

async function* prepareRows(
  input: InputRows,
  prepare: PrepareRow,
  signal?: AbortSignal,
): AsyncGenerator<SqlRow, void, unknown> {
  for await (const row of input) {
    signal?.throwIfAborted();
    await prepare(row);
    yield row;
  }
}

export function prepareWhereRows(
  input: InputRows,
  expressions: readonly Expr[],
  context: ExpressionContext,
  signal?: AbortSignal,
): AsyncGenerator<SqlRow, void, unknown> {
  return prepareRows(
    input,
    (row) => prepareWhereSubqueries(expressions, row, context),
    signal,
  );
}

export function prepareAggregateRows(
  input: InputRows,
  keys: readonly Expr[],
  calls: readonly ExprCall[],
  context: ExpressionContext,
  signal?: AbortSignal,
): AsyncGenerator<SqlRow, void, unknown> {
  return prepareRows(input, async (row) => {
    await prepareSubqueriesInExpressions(keys, row, context);
    for (const call of calls) {
      await prepareAggregateCallSubqueries(call, row, context);
    }
  }, signal);
}

export function prepareWindowRows(
  input: InputRows,
  windows: PreparedSelect['windowInputs'],
  context: ExpressionContext,
  signal?: AbortSignal,
): AsyncGenerator<SqlRow, void, unknown> {
  return prepareRows(input, async (row) => {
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
  }, signal);
}

export function prepareProjectionRows(
  input: InputRows,
  expressions: readonly Expr[],
  context: ExpressionContext,
  signal?: AbortSignal,
): AsyncGenerator<SqlRow, void, unknown> {
  return prepareRows(input, (row) => {
    return prepareSubqueriesInExpressions(expressions, row, context);
  }, signal);
}
