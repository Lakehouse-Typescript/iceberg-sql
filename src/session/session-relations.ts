import { invalidArgument } from '../shared/errors.ts';
import type {
  Expr,
  SelectFromStatement,
  ValuesStatement,
} from '../parser/ast.ts';
import {
  compileExpression,
  conjunction,
  decimalExpressionType,
  expressionType,
  referencePath,
} from '../expression/expression.ts';
import type { ScopeColumn } from '../expression/expression.ts';
import type { PlanStep, Relation } from '../query-plan/plan.ts';
import type { EngineColumn } from '../table-source/source.ts';
import {
  hasProjectionAggregate, referencedColumns,
} from '../query/subquery/subquery.ts';
import { windowCalls } from '../query/window/window.ts';
import {
  literalStorageType,
  outputColumn,
} from '../query-plan/output-column.ts';
import { profiled } from '../runtime/profile.ts';
import { mergeTypes, promoteValue, valueType } from '../values/values.ts';
import { isTimestampType } from '../values/temporal-types.ts';
import type { SqlRow, SqlType } from '../values/values.ts';
import { requireValue } from '../shared/require-value.ts';
import { memoryEstimateBytes } from '../runtime/memory-estimates.ts';
import type { DrainInput } from './session-plan.ts';
import {
  decimalTypeName,
  integralDecimalType,
  mergeDecimalTypes,
  promoteDecimalValue,
} from '../values/decimal-type.ts';
import type { DecimalType } from '../values/decimal-type.ts';
import { sameIdentifier } from '../parser/identifiers.ts';
import { subqueryMemory, workingMemory } from '../runtime/working-memory.ts';
import { checkResultRows } from '../runtime/query-limits.ts';
import {
  cooperativeYield,
  cooperativeYieldInterval,
  cooperativeYieldsEnabled,
} from '../runtime/cooperative.ts';

export const streamInput = () => false;
export const drainInput = () => true;

export function partitionDemand(
  statement: SelectFromStatement,
  inherited: DrainInput,
): DrainInput {
  if (
    statement.groupBy ||
    statement.orderBy?.length ||
    statement.having ||
    hasProjectionAggregate(statement) ||
    windowCalls(statement.columns.map(({ expr }) => expr)).length
  ) {
    return drainInput;
  }
  return statement.limit ? streamInput : inherited;
}

export function remainingWhere(
  terms: readonly Expr[],
  applied: ReadonlySet<number>,
): Expr | undefined {
  return conjunction(terms.filter((_, index) => !applied.has(index)));
}

export function projectedColumns(
  statement: SelectFromStatement,
  columns: readonly EngineColumn[],
  qualifier: string | undefined,
  joinKeys?: ReadonlySet<string>,
): EngineColumn[] {
  if (
    statement.columns?.some(
      ({ expr }) =>
        expr.type === 'ref' &&
        expr.name === '*' &&
        (!expr.table || sameIdentifier(expr.table.name, qualifier)),
    )
  ) {
    return [...columns];
  }
  const used = referencedColumns(statement);
  return columns.filter(
    ({ name, icebergFieldType }) =>
      (joinKeys && [...joinKeys].some((key) => sameIdentifier(key, name))) ||
      used.some(
        (ref) =>
          (sameIdentifier(ref.name, name) &&
            (!ref.table || sameIdentifier(ref.table.name, qualifier))) ||
          (icebergFieldType?.type === 'struct' &&
            referencePath(ref)
              .slice(0, -1)
              .some((part) => sameIdentifier(part, name))),
      ),
  );
}

export function projectInput(
  statement: SelectFromStatement,
  relation: Relation,
  qualifier: string | undefined,
  joinKeys?: ReadonlySet<string>,
): Relation {
  if (!relation.projectSlots) {
    return relation;
  }
  const needed = new Set(
    projectedColumns(statement, relation.columns, qualifier, joinKeys),
  );
  if (needed.size === relation.columns.length) {
    return relation;
  }
  const slots = relation.columns.flatMap((column, index) =>
    needed.has(column) ? [index] : [],
  );
  return relation.projectSlots(slots);
}

function relabel(
  relation: Relation,
  columns: readonly ScopeColumn[],
  aliasedColumns: boolean,
): Relation {
  const projectSlots = relation.projectSlots;
  return {
    columns,
    estimatedRows: relation.estimatedRows,
    plan: relation.plan,
    rows: relation.rows,
    ...(relation.joinInput && { joinInput: relation.joinInput }),
    ...(relation.aggregatePartitions && {
      aggregatePartitions: relation.aggregatePartitions,
    }),
    ...(relation.batches && { batches: relation.batches }),
    ...(relation.columnBatches && { columnBatches: relation.columnBatches }),
    ...(projectSlots && {
      projectSlots: (slots: readonly number[]) =>
        relabel(
          projectSlots.call(relation, slots),
          slots.map((slot) =>
            requireValue(columns[slot], 'Expected a column'),
          ),
          aliasedColumns,
        ),
    }),
    exposesDecimalCoefficients: relation.exposesDecimalCoefficients,
    ...(!aliasedColumns &&
      relation.runColumnPartitions && {
        runColumnPartitions: relation.runColumnPartitions,
      }),
    ...(relation.rowNumber && { rowNumber: relation.rowNumber }),
    ...(relation.leftJoinCounts && {
      leftJoinCounts: relation.leftJoinCounts,
    }),
    supportsRuntimeFilter: relation.supportsRuntimeFilter,
    supportsPartitionFilter: relation.supportsPartitionFilter,
    ...(relation.emptyAggregate && {
      emptyAggregate: relation.emptyAggregate,
    }),
  };
}

export function rename(
  relation: Relation,
  qualifier: string | undefined,
  names?: readonly { name: string }[] | null,
  namespace?: string,
): Relation {
  if (names && names.length > relation.columns.length) {
    throw invalidArgument(`Too many column aliases for ${qualifier}`);
  }
  const columns = relation.columns.map((column, index) => ({
    ...column,
    qualifier,
    namespace,
    name: names?.[index]?.name ?? column.name,
  }));
  return relabel(relation, columns, Boolean(names?.length));
}

const recursivePlans = new WeakMap<PlanStep, boolean>();

function containsRecursion(plan: PlanStep): boolean {
  const known = recursivePlans.get(plan);
  if (known !== undefined) {
    return known;
  }
  const recursive =
    plan.operator === 'RecursiveUnion' ||
    plan.inputs?.some(containsRecursion) === true;
  recursivePlans.set(plan, recursive);
  return recursive;
}

export function reuse(
  relation: Relation,
  retainRankLimit = false,
  statementLifetime = false,
): Relation {
  if (containsRecursion(relation.plan) && !statementLifetime) {
    return relation;
  }
  let cache: Promise<SqlRow[]> | undefined;
  return profiled({
    columns: relation.columns,
    estimatedRows: relation.estimatedRows,
    ...(relation.emptyAggregate && {
      emptyAggregate: relation.emptyAggregate,
    }),
    ...(retainRankLimit &&
      relation.rowNumber && { rowNumber: relation.rowNumber }),
    plan: { operator: 'CommonTable', inputs: [relation.plan] },
    async *rows(signal) {
      cache ??= (async () => {
        const result: SqlRow[] = [];
        const memory = statementLifetime
          ? workingMemory(signal)?.reserve('CommonTable')
          : subqueryMemory(signal, 'CommonTable');
        let count = 0;
        try {
          for await (const row of relation.rows(signal)) {
            if (signal && ++count % cooperativeYieldInterval === 0 &&
              cooperativeYieldsEnabled(signal)) {
              await cooperativeYield(signal);
            }
            memory?.row(row, memoryEstimateBytes.rowReference);
            result.push(row);
          }
          // CTE references can reuse these rows until the statement ends.
          return result;
        } catch (error) {
          memory?.release();
          throw error;
        }
      })();
      for (const row of await cache) {
        signal?.throwIfAborted();
        yield row;
      }
    },
  });
}

export async function* abortableRows(
  source: AsyncIterable<SqlRow, unknown, unknown>,
  signal: AbortSignal | undefined,
  maxResultRows?: number,
): AsyncGenerator<SqlRow, void, unknown> {
  signal?.throwIfAborted();
  let emitted = 0;
  for await (const row of source) {
    signal?.throwIfAborted();
    emitted++;
    if (
      signal && emitted % cooperativeYieldInterval === 0 &&
      cooperativeYieldsEnabled(signal)
    ) {
      await cooperativeYield(signal);
    }
    if (maxResultRows !== undefined) {
      checkResultRows(maxResultRows, emitted);
    }
    yield row;
  }
  signal?.throwIfAborted();
}

export function valuesRelation(
  statement: ValuesStatement,
  parameters: SqlRow,
  maxStringLength?: number,
): Relation {
  const context = { columns: [], parameters, maxStringLength };
  const width = requireValue(
    statement.values[0],
    'VALUES statement has no rows',
  ).length;
  if (statement.values.some((row) => row.length !== width)) {
    throw invalidArgument('VALUES rows must have equal width');
  }
  const types = Array<SqlType>(width).fill('unknown');
  const decimals: (DecimalType | undefined)[] = [];
  const nonFloatColumns = new Set<number>();
  const rows = statement.values.map((row) =>
    row.map((expression, index) => {
      const value = compileExpression(expression, context)([]);
      const inferred = expressionType(expression, context);
      const type = inferred === 'unknown' ? valueType(value) : inferred;
      types[index] = mergeTypes(
        requireValue(types[index], 'Missing VALUES column type'),
        type,
      );
      if (type !== 'unknown' && !nonFloatColumns.has(index) && (
        type !== 'double' ||
        outputColumn('', expression, context).icebergType !== 'float'
      )) {
        nonFloatColumns.add(index);
      }
      const fixed =
        type === 'decimal'
          ? decimalExpressionType(expression, context)
          : integralDecimalType(type);
      if (fixed) {
        const prior = decimals[index];
        decimals[index] = prior ? mergeDecimalTypes(prior, fixed) : fixed;
      }
      return value;
    }),
  );
  return profiled({
    columns: types.map((type, index) => {
      const fixed = decimals[index];
      let icebergType: string | undefined;
      if (type === 'decimal' && fixed) {
        icebergType = decimalTypeName(fixed);
      } else if (type === 'double' && !nonFloatColumns.has(index)) {
        icebergType = 'float';
      } else if (isTimestampType(type)) {
        icebergType = literalStorageType(
          type,
          rows.map((row) => row[index] ?? null),
        );
      }
      return {
        name: `col${index + 1}`,
        type,
        ...(icebergType && { icebergType }),
      };
    }),
    estimatedRows: rows.length,
    plan: { operator: 'Values' },
    async *rows(signal) {
      for (const row of rows) {
        signal?.throwIfAborted();
        yield row.map((value, index) => {
          const type = requireValue(types[index], 'Missing VALUES column type');
          const fixed = decimals[index];
          return type === 'decimal' && fixed
            ? promoteDecimalValue(value, fixed)
            : promoteValue(value, type);
        });
      }
    },
  });
}
