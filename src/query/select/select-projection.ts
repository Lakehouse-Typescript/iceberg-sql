import {
  pageColumnBatches,
  projectColumns, streamColumnRows, estimateProjectionBytes,
} from 'spark-typescript/execution';
import { SqlError } from '../../shared/errors.ts';
import type { PlanStep, Relation } from '../../query-plan/plan.ts';
import type { Expr } from '../../parser/ast.ts';
import {
  compileColumnExpression,
  compileExpression,
  expressionColumnIndices,
} from '../../expression/expression.ts';
import type {
  ColumnCursor, Evaluate, ScopeColumn,
} from '../../expression/expression.ts';
import {
  flattenBatches,
  materializeColumnBatches,
} from '../../query-plan/plan.ts';
import type { SqlRow } from '../../values/values.ts';
import {
  measureColumnBatches,
  measureRows,
} from '../../runtime/profile.ts';
import { requireValue } from '../../shared/require-value.ts';
import { workingMemory } from '../../runtime/working-memory.ts';
import {
  bindWhere, emptyLimitRows, filterColumnBatches, filteredRows, paginate,
  projectedBatches,
  projectRows,
} from './select-stream.ts';

interface DirectProjectionPlan {
  readonly source: Relation;
  readonly slots: readonly number[];
  readonly columns: readonly ScopeColumn[];
  readonly estimatedRows?: number | undefined;
  readonly residual: readonly Expr[];
  readonly parameters: SqlRow;
  readonly maxStringLength: number;
  readonly filterPlan?: { readonly detail?: string | undefined } | undefined;
  readonly limit: number;
  readonly offset: number;
}

export function lowerDirectProjection(
  {
    source,
    slots,
    columns,
    estimatedRows,
    residual,
    parameters,
    maxStringLength,
    filterPlan,
    limit,
    offset,
  }: DirectProjectionPlan,
  predicate?: Evaluate,
): Relation {
  const remapped = remapInputs(source, slots, residual);
  if (remapped) {
    ({ source, slots } = remapped);
    predicate = undefined;
  }
  const context = {
    columns: source.columns,
    parameters,
    maxStringLength,
  };
  predicate ??= bindWhere(residual, (term) => compileExpression(term, context));
  const columnPredicate = source.columnBatches
    ? bindWhere(residual, (term) => compileColumnExpression(term, context))
    : undefined;
  const filterStep = filterPlan && {
    operator: 'Filter',
    detail: filterPlan.detail,
    inputs: [source.plan],
  };
  const projectStep = {
    operator: 'Project',
    detail: columns.map(({ name }) => name).join(', '),
    inputs: [filterStep ?? source.plan],
  };
  const limitStep =
    limit !== Infinity || offset
      ? {
          operator: 'Limit',
          detail: `${limit}, offset ${offset}`,
          inputs: [projectStep],
        }
      : undefined;
  const project = (row: SqlRow) => slots.map((slot) => row[slot] ?? null);
  const { columnBatches, batches } = projectionReaders({
    source,
    slots,
    predicate,
    columnPredicate,
    maximumMatches: offset + limit,
    offset,
    limit,
    filterStep,
    projectStep,
    limitStep,
    project,
  });
  return {
    columns,
    plan: limitStep ?? projectStep,
    estimatedRows,
    get estimatedBytes() {
      return estimateProjectionBytes(
        source, estimatedRows, slots, source.projectSlots?.(slots),
      );
    },
    ...(batches && { batches }),
    ...(columnBatches && { columnBatches }),
    exposesDecimalCoefficients: columnBatches
      ? source.exposesDecimalCoefficients
      : undefined,
    ...(source.projectSlots && {
      projectSlots: (required: readonly number[]) =>
        lowerDirectProjection({
          source,
          slots: required.map((slot) =>
            requireValue(slots[slot], 'Expected a slot'),
          ),
          columns: required.map((slot) =>
            requireValue(columns[slot], 'Expected a column'),
          ),
          estimatedRows,
          residual,
          parameters,
          maxStringLength,
          filterPlan,
          limit,
          offset,
        }),
    }),
    rows(signal) {
      if (!limit) {
        return emptyLimitRows(limitStep, signal);
      }
      if (columnBatches) {
        return streamColumnRows(columnBatches(signal), signal);
      }
      if (batches) {
        return flattenBatches(batches(signal), signal);
      }
      const input = filteredRows(
        source.rows(signal), predicate, filterStep, signal,
      );
      const output = measureRows(
        projectStep, projectRows(input, project), signal,
      );
      return limitStep
        ? measureRows(limitStep, paginate(output, offset, limit), signal)
        : output;
    },
  };
}

function remapInputs(
  source: Relation,
  slots: readonly number[],
  residual: readonly Expr[],
): { source: Relation; slots: readonly number[] } | undefined {
  if (!source.projectSlots) {
    return;
  }
  const required = new Set(slots);
  for (const index of expressionColumnIndices(residual, source.columns)) {
    required.add(index);
  }
  if (required.size >= source.columns.length) {
    return;
  }
  const inputSlots = [...required].sort((left, right) => left - right);
  const positions = new Map(inputSlots.map((slot, index) => [slot, index]));
  return {
    source: source.projectSlots(inputSlots),
    slots: slots.map((slot) =>
      requireValue(positions.get(slot), 'Expected a projection slot'),
    ),
  };
}

interface ProjectionReaders {
  readonly source: Relation;
  readonly slots: readonly number[];
  readonly predicate: Evaluate | undefined;
  readonly maximumMatches: number;
  readonly offset: number;
  readonly limit: number;
  readonly columnPredicate: Evaluate<ColumnCursor> | undefined;
  readonly filterStep: PlanStep | undefined;
  readonly projectStep: PlanStep;
  readonly limitStep: PlanStep | undefined;
  readonly project: (row: SqlRow) => SqlRow;
}

function projectionReaders({
  source,
  slots,
  predicate,
  columnPredicate,
  maximumMatches,
  offset,
  limit,
  filterStep,
  projectStep,
  limitStep,
  project,
}: ProjectionReaders) {
  const sourceColumns = predicate && !columnPredicate
    ? undefined : source.columnBatches;
  const readColumns =
    sourceColumns &&
    async function* (signal?: AbortSignal) {
      const batches = sourceColumns(signal);
      const filtered = columnPredicate
        ? filterColumnBatches(batches, columnPredicate, signal, maximumMatches)
        : batches;
      const input = measureColumnBatches(filterStep, filtered, signal);
      for await (const batch of input) {
        yield projectColumns(batch, slots, () =>
          new SqlError('INTERNAL_ERROR', 'Expected a vector'),
        );
      }
    };
  const columnBatches = readColumns ? (signal?: AbortSignal) => {
    const projected = measureColumnBatches(
      projectStep, readColumns(signal), signal,
    );
    return limitStep
      ? measureColumnBatches(
          limitStep,
          pageColumnBatches(projected, offset, limit, signal),
          signal,
        )
      : projected;
    } : undefined;
  const rowBatches =
    source.batches && !limitStep
      ? projectedBatches(source, project, predicate, projectStep, filterStep)
      : undefined;
  const batches = columnBatches
    ? (signal?: AbortSignal) =>
        materializeColumnBatches(
          columnBatches(signal), signal, 0, Infinity, workingMemory(signal),
        )
    : rowBatches;
  return { columnBatches, batches };
}
