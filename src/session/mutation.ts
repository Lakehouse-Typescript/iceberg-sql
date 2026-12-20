import { invalidArgument, SqlError } from '../shared/errors.ts';
import { hasDuplicateIdentifiers } from '../parser/identifiers.ts';
import {
  columnIndex, compileExpression, compilePredicate,
  findColumnAccess,
} from '../expression/expression.ts';
import type {
  Evaluate,
  ExpressionContext,
  ScopeColumn,
} from '../expression/expression.ts';
import { conjunctions } from '../query/join/join.ts';
import {
  allRowsPredicate, translatePredicate,
} from '../table-source/scan-predicate.ts';
import type { ScanPredicate } from '../table-source/scan-predicate.ts';
import type { Relation } from '../query-plan/plan.ts';
import type { Assignment, Expr, MutationStatement } from '../parser/ast.ts';
import type { RuntimeTableProvider } from '../table-source/source.ts';
import { truth } from '../values/values.ts';
import type { SubqueryExpression } from '../expression/expression-context.ts';
import {
  prepareSubqueriesInExpression,
} from '../query/subquery/subquery-evaluate.ts';
import { refs } from '../query/subquery/subquery-expressions.ts';
import { requireValue } from '../shared/require-value.ts';
import { mergeKeys } from './merge-keys.ts';
import type { MergeKeys } from './merge-keys.ts';
import type { SqlRow, SqlValue } from '../values/values.ts';

function mutationRow(value: unknown): SqlRow {
  if (!Array.isArray(value)) {
    throw new SqlError(
      'INTERNAL_ERROR',
      'Mutation predicate received a non-row value',
    );
  }
  return value;
}

export type RowPatch = Readonly<Record<string, SqlValue>>;
export type RowAction =
  | { type: 'delete' }
  | { type: 'update'; values: RowPatch };
type UpdateRow = (row: SqlRow) => RowPatch;

export function mutationTargetColumns(
  provider: RuntimeTableProvider,
  target: MutationStatement['target'],
): ScopeColumn[] {
  const { alias, schema, name } = target;
  return provider.columns
    .filter(({ hidden }) => !hidden)
    .map((column) => ({
      ...column,
      qualifier: alias ?? name,
      namespace: alias === undefined ? schema : undefined,
    }));
}

export type MutationRequest = (
  | {
      type: 'delete'; where: ScanPredicate;
      whereAfterBind?: () => ScanPredicate | undefined;
      bind?: (signal?: AbortSignal) => Promise<void>;
      prepare?: (row: SqlRow, signal?: AbortSignal) => Promise<void>;
    }
  | {
      type: 'update'; where: ScanPredicate; update: UpdateRow;
      /** The update can be evaluated without a source row. */
      constant?: boolean;
      bind?: (signal?: AbortSignal) => Promise<void>;
      columnFiles?: boolean;
    }
  | {
      type: 'merge'; keys: MergeKeys;
      rows: AsyncIterable<SqlRow, unknown, unknown>;
      onMatch?: (target: SqlRow, source: SqlRow) => boolean;
      targetFilter?: ScanPredicate;
      matched?: (target: SqlRow, source: SqlRow) => RowAction | undefined;
      bySource?: (target: SqlRow) => RowAction | undefined;
      byTarget?: (source: SqlRow) => RowPatch | undefined;
    }
) & {
  signal?: AbortSignal | undefined;
  branch?: string | undefined;
};

function unique(names: readonly string[]): void {
  if (hasDuplicateIdentifiers(names)) {
    throw invalidArgument('Mutation target columns must be unique');
  }
}

function patch(
  names: readonly string[],
  values: readonly Evaluate[],
): UpdateRow {
  return (row) =>
    Object.fromEntries(names.map((name, index) => [
      name, requireValue(values[index], 'Missing assigned expression')(row),
    ]));
}

function assignments(
  items: readonly Assignment[],
  target: readonly ScopeColumn[],
  input: ExpressionContext,
): UpdateRow {
  const names = items.map(({ column }) =>
    requireValue(target[columnIndex(target, column)], 'Missing target').name,
  );
  unique(names);
  return patch(
    names,
    items.map(({ value }) => compileExpression(value, input)),
  );
}

function star(
  target: readonly ScopeColumn[],
  source: readonly ScopeColumn[],
  offset: number,
): UpdateRow {
  const names = target.map(({ name }) => name);
  const positions = names.map((name) =>
    columnIndex(source, { type: 'ref', name }),
  );
  return patch(
    names,
    positions.map(
      (position) => (row) =>
        requireValue(row[offset + position], 'Missing assignment input'),
    ),
  );
}

function insert(
  columns: readonly string[],
  values: readonly Expr[],
  target: readonly ScopeColumn[],
  input: ExpressionContext,
): UpdateRow {
  if (columns.length !== values.length) {
    throw invalidArgument('MERGE INSERT column and value counts differ');
  }
  const names = columns.map((name) => {
    const index = columnIndex(target, { type: 'ref', name });
    return requireValue(target[index], 'Missing target column').name;
  });
  unique(names);
  const missing = target.find(
    ({ name, nullable, hasWriteDefault }) =>
      nullable === false && !hasWriteDefault && !names.includes(name),
  );
  if (missing) {
    throw invalidArgument(
      `MERGE INSERT omits required column: ${missing.name}`,
    );
  }
  return patch(
    names,
    values.map((value) => compileExpression(value, input)),
  );
}

function mergeTargetFilter(
  on: Expr,
  target: readonly ScopeColumn[],
  source: readonly ScopeColumn[],
  parameters: SqlRow,
): ScanPredicate | undefined {
  const predicates: ScanPredicate[] = conjunctions(on).flatMap((term) => {
    const references = refs(term);
    const targetOnly = references.length > 0 && references.every(
      (reference) => findColumnAccess(target, reference) !== undefined &&
        findColumnAccess(source, reference) === undefined,
    );
    const translated = targetOnly
      ? translatePredicate(term, target, parameters)
      : undefined;
    return translated?.exact ? [translated.predicate] : [];
  });
  if (predicates.length === 1) {
    return predicates[0];
  }
  return predicates.length ? { op: 'and', predicates } : undefined;
}

function chooseAction<T>(
  choices: readonly { test: Evaluate | undefined; apply(row: SqlRow): T }[],
  row: SqlRow,
): T | undefined {
  return choices.find(({ test }) => !test || truth(test(row)) === true)
    ?.apply(row);
}

function merge(
  statement: Extract<MutationStatement, { type: 'merge' }>,
  target: readonly ScopeColumn[],
  source: Relation,
  parameters: SqlRow,
  signal?: AbortSignal,
  maxStringLength?: number,
): MutationRequest {
  const all = [...target, ...source.columns];
  const keys = mergeKeys(
    statement.on,
    target,
    source.columns,
    parameters,
    maxStringLength,
  );
  if (!keys.length) {
    throw invalidArgument(
      'MERGE ON equality must match a target column to a source column',
    );
  }
  const onEvaluate = compilePredicate(statement.on, {
    columns: all,
    parameters,
    maxStringLength,
  });
  const targetFilter = statement.actions.some(
    ({ match }) => match === 'by-source',
  )
    ? undefined
    : mergeTargetFilter(statement.on, target, source.columns, parameters);
  const matches: {
    test: Evaluate | undefined;
    apply(row: SqlRow): RowAction;
  }[] = [];
  const unmatchedSource: typeof matches = [];
  const unmatchedTarget: { test: Evaluate | undefined; apply: UpdateRow }[] =
    [];
  const terminal = new Set<string>();
  const columnsByMatch = {
    matched: all,
    'by-source': target,
    'by-target': source.columns,
  };
  for (const { match, when, action } of statement.actions) {
    if (terminal.has(match)) {
      throw invalidArgument(
        'An unconditional MERGE clause must be last for its match type',
      );
    }
    if (!when) {
      terminal.add(match);
    }
    const context: ExpressionContext = {
      columns: columnsByMatch[match], parameters,
      maxStringLength,
    };
    const test = when ? compilePredicate(when, context) : undefined;
    if (action.type === 'insert') {
      const names =
        action.columns?.map(({ name }) => name) ??
        target.map(({ name }) => name);
      const apply =
        action.values === '*'
          ? star(target, source.columns, 0)
          : insert(names, action.values, target, context);
      unmatchedTarget.push({ test, apply });
      continue;
    }
    let apply: (row: SqlRow) => RowAction;
    if (action.type === 'delete') {
      apply = () => ({ type: 'delete' });
    } else {
      const evaluate =
        action.assignments === '*'
          ? star(
              target,
              match === 'matched' ? source.columns : [],
              target.length,
            )
          : assignments(action.assignments, target, context);
      apply = (row) => ({ type: 'update', values: evaluate(row) });
    }
    (match === 'by-source' ? unmatchedSource : matches).push({ test, apply });
  }
  return {
    type: 'merge',
    keys,
    onMatch: (target, source) =>
      truth(onEvaluate([...target, ...source])) === true,
    ...(targetFilter && { targetFilter }),
    signal,
    rows: source.rows(signal),
    ...(matches.length && {
      matched: (target: SqlRow, source: SqlRow) =>
        chooseAction(matches, [...target, ...source]),
    }),
    ...(unmatchedSource.length && {
      bySource: (target: SqlRow) => chooseAction(unmatchedSource, target),
    }),
    ...(unmatchedTarget.length && {
      byTarget: (source: SqlRow) => chooseAction(unmatchedTarget, source),
    }),
  };
}

function mutationWhere(
  expression: Expr | undefined,
  target: readonly ScopeColumn[],
  parameters: SqlRow,
  context: ExpressionContext,
): ScanPredicate {
  if (!expression) {
    return allRowsPredicate(target);
  }
  const translated = translatePredicate(expression, target, parameters);
  if (translated?.exact) {
    return translated.predicate;
  }
  const evaluate = compilePredicate(expression, context);
  return { op: 'runtime',
    evaluate: (row) => truth(evaluate(mutationRow(row))) === true,
  };
}

type DeleteRequest = Extract<MutationRequest, { type: 'delete' }>;

function deleteMutation(
  where: ScanPredicate,
  whereExpression: Expr | undefined,
  target: readonly ScopeColumn[],
  parameters: SqlRow,
  context: ExpressionContext,
  subqueries: ReadonlyMap<Expr, SubqueryExpression> | undefined,
  signal?: AbortSignal,
  branch?: string,
): DeleteRequest {
  const whereAfterBind = whereExpression && subqueries?.size
    ? () => {
      const membershipValues = new Map<Expr, readonly SqlValue[]>();
      for (const [expression, subquery] of subqueries ?? []) {
        const values = subquery.membershipValues?.();
        if (values !== undefined) {
          membershipValues.set(expression, values);
        }
      }
      const translated = membershipValues.size
        ? translatePredicate(
          whereExpression, target, parameters, 'where', membershipValues,
        )
        : undefined;
      return translated?.exact ? translated.predicate : undefined;
    }
    : undefined;
  return {
    type: 'delete',
    where,
    ...(whereAfterBind && { whereAfterBind }),
    ...(subqueries?.size && {
      bind: async (signal) => {
        for (const subquery of subqueries.values()) {
          if (!subquery.outerExpressions.length) {
            await subquery.bind?.(signal);
          }
        }
      },
      prepare: async (row, signal) => {
        for (const subquery of subqueries.values()) {
          if (subquery.outerExpressions.length) {
            await subquery.bind?.(signal, [row]);
          }
        }
        await prepareSubqueriesInExpression(
          requireValue(whereExpression, 'Missing DELETE predicate'),
          row,
          context,
        );
      },
    }),
    signal,
    ...(branch !== undefined && { branch }),
  };
}

export function mutationRequest(
  statement: MutationStatement,
  provider: RuntimeTableProvider,
  parameters: SqlRow,
  source?: Relation, signal?: AbortSignal,
  updateOptions?: { readonly columnFiles?: boolean },
  maxStringLength?: number,
  subqueries?: ReadonlyMap<Expr, SubqueryExpression>,
): MutationRequest {
  const target = mutationTargetColumns(provider, statement.target);
  const branch = statement.target.branch;
  if (statement.type === 'merge') {
    const request = merge(
      statement,
      target,
      requireValue(source, 'Missing MERGE source'),
      parameters,
      signal,
      maxStringLength,
    );
    return branch === undefined ? request : { ...request, branch };
  }
  const context: ExpressionContext = {
    columns: target,
    parameters,
    maxStringLength,
    ...(subqueries !== undefined && { subqueries }),
  };
  const whereExpression = statement.where;
  const where = mutationWhere(whereExpression, target, parameters, context);
  if (statement.type === 'delete') {
    return deleteMutation(where, whereExpression, target, parameters, context,
      subqueries, signal, branch);
  }
  const bind = subqueries?.size
    ? async (signal?: AbortSignal) => {
      for (const subquery of subqueries.values()) {
        if (subquery.outerExpressions.length) {
          throw new SqlError(
            'UNSUPPORTED_FEATURE',
            'Correlated subqueries in UPDATE conditions are unsupported',
          );
        }
        await subquery.bind?.(signal);
      }
    }
    : undefined;
  return {
    type: 'update',
    update: assignments(statement.assignments, target, context),
    ...(statement.assignments.every(({ value }) =>
      value.type === 'null' || value.type === 'boolean' ||
      value.type === 'integer' || value.type === 'numeric' ||
      value.type === 'double' || value.type === 'string'
    ) && { constant: true }),
    where,
    ...(bind && { bind }),
    signal,
    ...(branch !== undefined && { branch }),
    ...(updateOptions?.columnFiles === undefined
      ? {}
      : { columnFiles: updateOptions.columnFiles }),
  };
}
