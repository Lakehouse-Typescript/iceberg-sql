import { invalidArgument } from '../shared/errors.ts';
import {
  columnIndex, compileExpression, compilePredicate,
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
import type { TableProvider } from '../table-source/source.ts';
import { truth } from '../values/values.ts';
import type { SubqueryExpression } from '../expression/expression-context.ts';
import {
  prepareSubqueriesInExpression,
} from '../query/subquery/subquery-evaluate.ts';
import { requireValue } from '../shared/require-value.ts';
import type { SqlRow, SqlType, SqlValue } from '../values/values.ts';

export type RowPatch = Readonly<Record<string, SqlValue>>;
export type RowAction =
  | { type: 'delete' }
  | { type: 'update'; values: RowPatch };
type UpdateRow = (row: SqlRow) => RowPatch;
type MergeKeys = readonly {
  column: string;
  index: number;
  sourceType?: SqlType;
  nullsMatch: boolean;
}[];

export type MutationRequest = (
  | {
      type: 'delete';
      where: ScanPredicate;
      whereAfterBind?: () => ScanPredicate | undefined;
      bind?: (signal?: AbortSignal) => Promise<void>;
      prepare?: (row: SqlRow, signal?: AbortSignal) => Promise<void>;
    }
  | {
      type: 'update';
      where: ScanPredicate;
      update: UpdateRow;
      columnFiles?: boolean;
    }
  | {
      type: 'merge';
      keys: MergeKeys;
      rows: AsyncIterable<SqlRow, unknown, unknown>;
      matched?: (target: SqlRow, source: SqlRow) => RowAction | undefined;
      bySource?: (target: SqlRow) => RowAction | undefined;
      byTarget?: (source: SqlRow) => RowPatch | undefined;
      whenMatchedIsUnconditionalDelete?: boolean;
    }
) & {
  signal?: AbortSignal | undefined;
  branch?: string | undefined;
};

function unique(names: readonly string[]): void {
  if (new Set(names).size !== names.length) {
    throw invalidArgument('Mutation target columns must be unique');
  }
}

function patch(
  names: readonly string[],
  values: readonly Evaluate[],
): UpdateRow {
  return (row) =>
    Object.fromEntries(
      names.map((name, index) => [
        name,
        requireValue(values[index], 'Missing assigned expression')(row),
      ]),
    );
}

function assignments(
  items: readonly Assignment[],
  target: readonly ScopeColumn[],
  input: ExpressionContext,
): UpdateRow {
  const names = items.map(
    ({ column }) =>
      requireValue(target[columnIndex(target, column)], 'Missing target')
        .name,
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

function mergeKeys(
  on: Expr,
  target: readonly ScopeColumn[],
  source: readonly ScopeColumn[],
): MergeKeys {
  const all = [...target, ...source];
  const keys = conjunctions(on).map((term) => {
    if (
      term.type !== 'binary' ||
      (term.op !== '=' && term.op !== 'IS NOT DISTINCT FROM') ||
      term.left.type !== 'ref' ||
      term.right.type !== 'ref'
    ) {
      throw invalidArgument(
        'MERGE ON requires column equalities between the target and source',
      );
    }
    const left = columnIndex(all, term.left);
    const right = columnIndex(all, term.right);
    const [column, sourceIndex] =
      left < target.length ? [left, right] : [right, left];
    if (column >= target.length || sourceIndex < target.length) {
      throw invalidArgument(
        'Each MERGE ON equality must match a target column to a source column',
      );
    }
    return {
      column: requireValue(target[column], 'Missing MERGE target column')
        .name,
      index: sourceIndex - target.length,
      sourceType: requireValue(all[sourceIndex], 'Missing MERGE source column')
        .type,
      nullsMatch: term.op === 'IS NOT DISTINCT FROM',
    };
  });
  unique(keys.map(({ column }) => column));
  return keys;
}

function chooseAction<T>(
  choices: readonly { test: Evaluate | undefined; apply(row: SqlRow): T }[],
  row: SqlRow,
): T | undefined {
  for (const { test, apply } of choices) {
    if (!test || truth(test(row)) === true) {
      return apply(row);
    }
  }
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
  const keys = mergeKeys(statement.on, target, source.columns);
  const matchedClauses = statement.actions.filter(
    ({ match }) => match === 'matched',
  );
  const whenMatchedIsUnconditionalDelete =
    matchedClauses.length === 1 && !matchedClauses[0]?.when &&
    matchedClauses[0]?.action.type === 'delete';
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
    ...(whenMatchedIsUnconditionalDelete && {
      whenMatchedIsUnconditionalDelete: true,
    }),
  };
}

export function mutationRequest(
  statement: MutationStatement,
  provider: TableProvider,
  parameters: SqlRow,
  source?: Relation,
  signal?: AbortSignal,
  updateOptions?: { readonly columnFiles?: boolean },
  maxStringLength?: number,
  subqueries?: ReadonlyMap<Expr, SubqueryExpression>,
): MutationRequest {
  const { alias, schema, name } = statement.target;
  const target = provider.columns
    .filter(({ hidden }) => !hidden)
    .map((column) => ({
      ...column,
      qualifier: alias ?? name,
      namespace: alias === undefined ? schema : undefined,
    }));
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
  const context = { columns: target, parameters, maxStringLength, subqueries };
  let where: ScanPredicate;
  if (statement.where) {
    const translated = translatePredicate(
      statement.where,
      target,
      parameters,
    );
    if (translated?.exact) {
      where = translated.predicate;
    } else {
      const evaluate = compilePredicate(statement.where, context);
      where = {
        op: 'runtime',
        evaluate: (row) => truth(evaluate(row as SqlRow)) === true,
      };
    }
  } else {
    where = allRowsPredicate(target);
  }
  if (statement.type === 'delete') {
    const whereAfterBind = statement.where && subqueries?.size
      ? () => {
        const membershipValues = new Map<Expr, readonly SqlValue[]>();
        for (const [expression, subquery] of subqueries) {
          const values = subquery.membershipValues?.();
          if (values !== undefined) {
            membershipValues.set(expression, values);
          }
        }
        if (!membershipValues.size) {
          return;
        }
        const translated = translatePredicate(
          statement.where,
          target,
          parameters,
          'where',
          membershipValues,
        );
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
          await prepareSubqueriesInExpression(statement.where!, row, context);
        },
      }),
      signal,
      ...(branch !== undefined && { branch }),
    };
  }
  return {
    type: 'update',
    update: assignments(statement.assignments, target, context),
    where,
    signal,
    ...(branch !== undefined && { branch }),
    ...(updateOptions?.columnFiles === undefined
      ? {}
      : { columnFiles: updateOptions.columnFiles }),
  };
}
