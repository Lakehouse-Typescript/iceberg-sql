import type { PlanStep, Relation } from '../../query-plan/plan.ts';
import type { Expr } from '../../parser/ast.ts';
import {
  columnAccess,
  compileExpression,
  expressionChildren,
} from '../../expression/expression.ts';
import { findColumnAccess } from '../../expression/expression-columns.ts';
import type { Evaluate, ScopeColumn } from '../../expression/expression.ts';
import {
  flattenBatches,
  materializeColumnBatches,
} from '../../query-plan/plan.ts';
import type { SqlRow } from '../../values/values.ts';
import {
  measureBatches,
  measureColumnBatches,
  measureRows,
} from '../../runtime/profile.ts';
import { requireValue } from '../../shared/require-value.ts';
import {
  bindWhere, emptyLimitRows, filteredRows, paginate, projectedBatches,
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
  predicate ??= bindWhere(residual, (term) =>
    compileExpression(term, {
      columns: source.columns,
      parameters,
      maxStringLength,
    }),
  );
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
  const { readColumns, columnBatches, batches } = projectionReaders({
    source,
    slots,
    predicate,
    filterStep,
    projectStep,
    limitStep,
    project,
  });
  return {
    columns,
    plan: limitStep ?? projectStep,
    estimatedRows,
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
      if (batches) {
        return flattenBatches(batches(signal), signal);
      }
      if (readColumns) {
        const page = materializeColumnBatches(
          readColumns(signal), signal, offset, limit,
        );
        const rows = flattenBatches(
          measureBatches(projectStep, page, signal), signal,
        );
        return limitStep
          ? measureRows(limitStep, rows, signal)
          : rows;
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
  const visit = (expr: Expr): void => {
    if (expr.type === 'ref') {
      if (
        expr.dateFallback && !findColumnAccess(source.columns, expr)
      ) {
        return;
      }
      required.add(columnAccess(source.columns, expr).index);
    } else {
      expressionChildren(expr).forEach(visit);
    }
  };
  residual.forEach(visit);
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
  readonly filterStep: PlanStep | undefined;
  readonly projectStep: PlanStep;
  readonly limitStep: PlanStep | undefined;
  readonly project: (row: SqlRow) => SqlRow;
}

function projectionReaders({
  source,
  slots,
  predicate,
  filterStep,
  projectStep,
  limitStep,
  project,
}: ProjectionReaders) {
  const sourceColumns = predicate ? undefined : source.columnBatches;
  const readColumns =
    sourceColumns &&
    async function* (signal?: AbortSignal) {
      const input = measureColumnBatches(
        filterStep, sourceColumns(signal), signal,
      );
      for await (const { rowCount, vectors } of input) {
        yield {
          rowCount,
          vectors: slots.map((slot) =>
            requireValue(vectors[slot], 'Expected a vector'),
          ),
        };
      }
    };
  const columnBatches =
    readColumns && !limitStep
      ? (signal?: AbortSignal) =>
          measureColumnBatches(projectStep, readColumns(signal), signal)
      : undefined;
  const rowBatches =
    source.batches && !limitStep
      ? projectedBatches(source, project, predicate, projectStep, filterStep)
      : undefined;
  const batches = columnBatches
    ? (signal?: AbortSignal) =>
        materializeColumnBatches(columnBatches(signal), signal)
    : rowBatches;
  return { readColumns, columnBatches, batches };
}
