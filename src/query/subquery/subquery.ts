import { workingMemory } from '../../runtime/working-memory.ts';
import { maxBufferedSubqueryRows } from './subquery-policy.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';
import {
  cooperativeYield,
  cooperativeYieldInterval,
  cooperativeYieldsEnabled,
} from '../../runtime/cooperative.ts';
import {
  columnAccess,
  compileExpression,
  conjunction,
  expressionKey,
  expressionType,
  findColumnAccess,
} from '../../expression/expression.ts';
import type {
  Evaluate,
  ExpressionContext,
  ScopeColumn,
  SubqueryExpression,
} from '../../expression/expression.ts';
import { conjunctions } from '../join/join.ts';
import type {
  Relation,
  RowBatch,
  RuntimeFilter,
} from '../../query-plan/plan.ts';
import { SqlError } from '../../shared/errors.ts';
import { measureWork, profiled } from '../../runtime/profile.ts';
import { requireValue } from '../../shared/require-value.ts';
import type { Expr, SelectFromStatement } from '../../parser/ast.ts';
import { groupingExpressions, isGroupingClause } from '../../parser/ast.ts';
import { correlated } from './subquery-correlated.ts';
import {
  collect,
  correlation,
  hasProjectionAggregate,
  refs,
} from './subquery-expressions.ts';
import { uncorrelated } from './subquery-independent.ts';
import type {
  BoundSubquery,
  Correlation,
  PlanQuery,
  Resolver,
  Subquery,
} from './subquery-types.ts';
import type { SqlRow, SqlType, SqlValue } from '../../values/values.ts';

export {
  hasProjectionAggregate,
  isQuery,
  referencedColumns,
} from './subquery-expressions.ts';

export interface SubqueryPlanner {
  schema(statement: SelectFromStatement): readonly ScopeColumn[];
  plan: PlanQuery;
}

function resolveSubquery(
  subquery: Subquery,
  columns: readonly ScopeColumn[],
  parameters: SqlRow,
  { schema, plan }: SubqueryPlanner,
  operandType: SqlType | undefined,
): Resolver {
  const { statement } = subquery;
  if (statement.type !== 'select') {
    return uncorrelated(subquery, plan, operandType);
  }
  const local = schema(statement);
  const keys: Correlation[] = [];
  const residual: Expr[] = [];
  const filters: Expr[] = [];
  for (const test of conjunctions(statement.where)) {
    if (refs(test).every((ref) => findColumnAccess(local, ref))) {
      filters.push(test);
      continue;
    }
    const key =
      test.type === 'binary' && test.op === '='
        ? correlation(test.left, test.right, local, columns)
        : undefined;
    if (key) {
      keys.push(key);
    } else {
      residual.push(test);
    }
  }
  const groupingKeys = groupingExpressions(statement.groupBy);
  const simpleGrouping = Boolean(statement.groupBy) &&
    statement.groupBy?.items.every((item) => !isGroupingClause(item));
  const having: Expr[] = [];
  let correlatedHaving = false;
  for (const test of conjunctions(statement.having)) {
    if (refs(test).every((ref) => findColumnAccess(local, ref))) {
      having.push(test);
      continue;
    }
    const key =
      test.type === 'binary' && test.op === '='
        ? correlation(test.left, test.right, local, columns)
        : undefined;
    if (
      key && simpleGrouping && groupingKeys.some((group) =>
        expressionKey(group, local) === expressionKey(key.inner, local)
      )
    ) {
      keys.push(key);
      correlatedHaving = true;
      continue;
    }
    if (
      refs(test).some(
        (ref) =>
          !findColumnAccess(local, ref) && findColumnAccess(columns, ref),
      )
    ) {
      throw new SqlError(
        'UNSUPPORTED_FEATURE',
        'Correlated HAVING must compare a grouping expression using equality',
      );
    }
    having.push(test);
  }
  const correlatedStatement = correlatedHaving
    ? { ...statement, having: conjunction(having) }
    : statement;
  const hasOuterResidual = residual.some((test) =>
    refs(test).some(
      (ref) =>
        !findColumnAccess(local, ref) && findColumnAccess(columns, ref),
    ),
  );
  return keys.length || hasOuterResidual
    ? correlated(
        subquery,
        correlatedStatement,
        keys,
        residual,
        filters,
        local,
        columns,
        parameters,
        plan,
        operandType,
      )
    : uncorrelated(subquery, plan, operandType);
}

interface SubqueryEntry {
  readonly resolver: Resolver;
  readonly filterColumn: number | undefined;
  bind(signal?: AbortSignal, outerRows?: readonly SqlRow[]): Promise<void>;
}

function prepareEntry(
  subquery: Subquery,
  source: Relation,
  parameters: SqlRow,
  planner: SubqueryPlanner,
  subqueries: Map<Expr, SubqueryExpression>,
  whereTerms: ReadonlySet<Expr>,
): SubqueryEntry {
  const { operand } = subquery;
  const context = { columns: source.columns, parameters, subqueries };
  const operandType = operand ? expressionType(operand, context) : undefined;
  const resolver = resolveSubquery(
    subquery,
    source.columns,
    parameters,
    planner,
    operandType,
  );
  let evaluate: BoundSubquery | undefined;
  const rowResults = new WeakMap<SqlRow, { value: SqlValue }>();
  const operandEvaluators = new WeakMap<ExpressionContext, Evaluate>();
  const operandEvaluator = (context: ExpressionContext) => {
    if (!operand) {
      return;
    }
    let probe = operandEvaluators.get(context);
    if (!probe) {
      probe = compileExpression(operand, context);
      operandEvaluators.set(context, probe);
    }
    return probe;
  };
  // An uncorrelated IN set is fully built at bind time. A column probe
  // needs neither asynchronous preparation nor an entry in the row cache.
  const inlineLookup = !!resolver.membershipValues && operand?.type === 'ref';
  const expression = {
    inlineLookup,
    type: resolver.type,
    fieldType: resolver.fieldType,
    operand,
    outerExpressions: resolver.outerExpressions ?? [],
    ...(resolver.membershipValues && {
      membershipValues: resolver.membershipValues,
    }),
    async bind(signal, outerRows) {
      if (subquery.skipped) {
        return;
      }
      evaluate = await measureWork(resolver.plan, signal, () =>
        resolver.bind(signal, outerRows),
      );
    },
    compile(context: ExpressionContext) {
      const probe = operandEvaluator(context);
      return (row) => {
        const prepared = rowResults.get(row);
        if (prepared) {
          return prepared.value;
        }
        const value = requireValue(
          evaluate,
          'Subquery evaluated before binding',
        )(
          row,
          probe,
        );
        if (value instanceof Promise) {
          throw new SqlError(
            'INTERNAL_ERROR',
            'Async subquery evaluation was not prepared',
          );
        }
        if (!inlineLookup) {
          rowResults.set(row, { value });
        }
        return value;
      };
    },
    async prepare(row, context) {
      const prepared = rowResults.get(row);
      if (prepared) {
        return prepared.value;
      }
      const probe = operandEvaluator(context);
      const value = await requireValue(
        evaluate,
        'Subquery evaluated before binding',
      )(row, probe);
      rowResults.set(row, { value });
      return value;
    },
  } satisfies SubqueryExpression;
  subqueries.set(subquery.expression, expression);
  const column =
    !subquery.skipped &&
    resolver.integerKeys &&
    source.supportsRuntimeFilter &&
    whereTerms.has(subquery.expression) &&
    operand?.type === 'ref'
      ? columnAccess(source.columns, operand)
      : undefined;
  return {
    resolver,
    filterColumn: column && !column.path.length ? column.index : undefined,
    bind: (signal, outerRows) =>
      expression.bind(signal, outerRows),
  };
}

function subqueryBinding(
  entries: readonly SubqueryEntry[],
  consumesInput: boolean,
  drainsInput: () => boolean,
) {
  let ready: Promise<void> | undefined;
  let runtimeFilter: RuntimeFilter | undefined;
  const filterEntries = entries.filter(
    ({ filterColumn }) => filterColumn !== undefined,
  );
  let filtersReady: Promise<void> | undefined;
  const bindFilters = (signal?: AbortSignal) =>
    (filtersReady ??= (async () => {
      for (const entry of filterEntries) {
        await entry.bind(signal);
        const values = entry.resolver.integerKeys?.();
        if (
          values &&
          (!runtimeFilter || values.length < runtimeFilter.values.length)
        ) {
          const column = requireValue(
            entry.filterColumn,
            'Missing filter slot',
          );
          runtimeFilter = { column, values };
        }
      }
    })());
  const bind = (signal?: AbortSignal, outerRows?: readonly SqlRow[]) => {
    return (ready ??= (async () => {
      await bindFilters(signal);
      for (const entry of entries) {
        if (entry.filterColumn === undefined) {
          await entry.bind(signal, outerRows);
        }
      }
    })());
  };
  const hasRestrictableSubquery = entries.some(
    ({ resolver }) => resolver.usesOuterKeySet,
  );
  return {
    bind,
    bindFilters,
    started: () => ready !== undefined,
    filters: () => runtimeFilter && [runtimeFilter],
    shouldBuffer: () =>
      !ready && hasRestrictableSubquery && (consumesInput || drainsInput()),
  };
}

function boundSource(
  source: Relation,
  entries: readonly SubqueryEntry[],
  consumesInput: boolean,
  drainsInput: () => boolean,
): Relation {
  const binding = subqueryBinding(entries, consumesInput, drainsInput);
  async function* boundBatches(
    signal?: AbortSignal,
  ): AsyncGenerator<RowBatch, void, unknown> {
    const readBatches = requireValue(source.batches, 'Missing input batches');
    if (!binding.shouldBuffer()) {
      await binding.bind(signal);
      yield* readBatches.call(source, signal, binding.filters());
      return;
    }
    let buffered: SqlRow[] = [];
    let processed = 0;
    const memory = workingMemory(signal)?.reserve('Correlated outer rows');
    try {
      await binding.bindFilters(signal);
      for await (const batch of readBatches.call(
        source,
        signal,
        binding.filters(),
      )) {
        if (binding.started()) {
          yield batch;
          continue;
        }
        for await (const row of batch) {
          if (signal && ++processed % cooperativeYieldInterval === 0 &&
            cooperativeYieldsEnabled(signal)) {
            await cooperativeYield(signal);
          } else {
            signal?.throwIfAborted();
          }
          memory?.row(row, memoryEstimateBytes.rowReference);
          buffered.push(row);
          if (buffered.length === maxBufferedSubqueryRows) {
            await binding.bind(signal);
            yield buffered;
            buffered = [];
            memory?.release();
          }
        }
        if (binding.started() && buffered.length) {
          yield buffered;
          buffered = [];
          memory?.release();
        }
      }
      await binding.bind(signal, buffered);
      if (buffered.length) {
        yield buffered;
      }
    } finally {
      memory?.release();
    }
  }
  return profiled({
    columns: source.columns,
    estimatedRows: source.estimatedRows,
    plan: {
      operator: 'BindSubqueries',
      inputs: [source.plan, ...entries.map(({ resolver }) => resolver.plan)],
    },
    ...(source.batches && { batches: boundBatches }),
    async *rows(signal) {
      if (!binding.shouldBuffer()) {
        await binding.bind(signal);
        yield* source.rows(signal, binding.filters());
        return;
      }
      let buffered: SqlRow[] = [];
      let processed = 0;
      let released = false;
      const memory = workingMemory(signal)?.reserve(
        'Correlated outer rows',
      );
      const release = () => {
        if (!released) {
          memory?.release();
          released = true;
        }
      };
      try {
        await binding.bindFilters(signal);
        for await (const row of source.rows(
          signal,
          binding.filters(),
        )) {
          if (binding.started()) {
            yield row;
            continue;
          }
          if (signal && ++processed % cooperativeYieldInterval === 0 &&
            cooperativeYieldsEnabled(signal)) {
            await cooperativeYield(signal);
          } else {
            signal?.throwIfAborted();
          }
          memory?.row(row, memoryEstimateBytes.rowReference);
          buffered.push(row);
          if (buffered.length > maxBufferedSubqueryRows) {
            await binding.bind(signal);
            yield* buffered;
            buffered = [];
            release();
          }
        }
        await binding.bind(signal, buffered);
        yield* buffered;
      } finally {
        release();
      }
    },
  });
}

export function prepareSubqueries(
  statement: SelectFromStatement,
  source: Relation,
  parameters: SqlRow,
  createPlanner: () => SubqueryPlanner,
  drainsInput: () => boolean,
): { source: Relation; subqueries: ReadonlyMap<Expr, SubqueryExpression> } {
  const subqueries = new Map<Expr, SubqueryExpression>();
  const whereTerms = new Set(conjunctions(statement.where));
  const entries = collect(statement).map((subquery) =>
    prepareEntry(
      subquery,
      source,
      parameters,
      createPlanner(),
      subqueries,
      whereTerms,
    ),
  );
  if (!entries.length) {
    return { source, subqueries };
  }
  const consumesInput =
    Boolean(statement.groupBy) || hasProjectionAggregate(statement);
  return {
    source: boundSource(source, entries, consumesInput, drainsInput),
    subqueries,
  };
}
