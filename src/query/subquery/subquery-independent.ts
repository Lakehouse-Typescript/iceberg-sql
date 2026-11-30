import { invalidArgument, SqlError } from '../../shared/errors.ts';
import {
  maximumSigned32, minimumSigned32, minimumSigned64, signed64Limit,
} from '../../values/constants.ts';
import type { Relation } from '../../query-plan/plan.ts';
import { requireValue } from '../../shared/require-value.ts';
import type { PlanQuery, Resolver, Subquery } from './subquery-types.ts';
import {
  checkComparable,
  comparisonCoercion,
  prepareMembership,
} from '../../values/values.ts';
import {
  subqueryMemory, workingMemory,
} from '../../runtime/working-memory.ts';
import {
  aggregateOrder,
  hasProjectionAggregate,
} from './subquery-expressions.ts';
import { groupingExpressions } from '../../parser/ast.ts';
import type { Expr, SelectStatement } from '../../parser/ast.ts';
import type { SqlType, SqlValue } from '../../values/values.ts';
import { maxInlineMembershipValues } from './subquery-policy.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';

function checkScalar(relation: Relation): void {
  if (relation.columns.length !== 1) {
    throw invalidArgument(
      'Scalar and IN subqueries must return exactly one column',
    );
  }
}

function existenceQuery(statement: SelectStatement): SelectStatement {
  if (statement.type === 'with') {
    const body = existenceQuery(statement.in);
    return body === statement.in ? statement : { ...statement, in: body };
  }
  if (
    statement.type !== 'select' ||
    (statement.distinct && statement.limit?.offset)
  ) {
    return statement;
  }
  if (statement.groupBy && (
    statement.columns.some(({ alias }) => alias) ||
    groupingExpressions(statement.groupBy).some(({ type }) =>
      type === 'integer',
    )
  )) {
    return statement;
  }
  const aggregate = hasProjectionAggregate(statement) ||
    Boolean(aggregateOrder(statement)?.length);
  const expr: Expr = !statement.groupBy && aggregate
    ? { type: 'call', function: { name: 'count' }, args: [
        { type: 'ref', name: '*' },
      ] }
    : { type: 'integer', value: '1' };
  return {
    ...statement, distinct: undefined, orderBy: undefined,
    columns: [{ expr }],
  };
}

function integerFilter(
  values: readonly SqlValue[],
  type: SqlType,
): (number | bigint)[] | undefined {
  if (values.length > maxInlineMembershipValues) {
    return;
  }
  const keys = new Set<number | bigint>();
  for (const value of values) {
    if (value === null) {
      continue;
    }
    if (
      (type === 'integer' &&
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= minimumSigned32 &&
        value <= maximumSigned32) ||
      (type === 'bigint' &&
        typeof value === 'bigint' &&
        value >= minimumSigned64 &&
        value < signed64Limit)
    ) {
      keys.add(value);
    } else {
      return;
    }
  }
  return [...keys];
}

export function uncorrelated(
  subquery: Subquery,
  plan: PlanQuery,
  operandType?: SqlType,
): Resolver {
  const { statement, kind } = subquery;
  const original = plan(statement, false, kind === 'IN' || kind === 'NOT IN');
  const existence = kind === 'exists' ? existenceQuery(statement) : statement;
  const relation = existence === statement ? original : plan(existence);
  if (subquery.kind !== 'exists') {
    checkScalar(relation);
  }
  const type = relation.columns[0]?.type ?? 'unknown';
  if (operandType) {
    checkComparable(operandType, type);
  }
  const coercion = operandType && comparisonCoercion([operandType, type]);
  const canPush =
    subquery.kind === 'IN' &&
    operandType === type &&
    (type === 'bigint' || type === 'integer');
  let integerKeys: (number | bigint)[] | undefined;
  return {
    type: subquery.kind === 'scalar' ? type : 'boolean',
    fieldType:
      subquery.kind === 'scalar'
        ? (relation.columns[0]?.icebergFieldType ??
          relation.columns[0]?.icebergType)
        : undefined,
    plan: {
      operator: `Subquery ${subquery.kind}`,
      inputs: [relation.plan],
    },
    ...(canPush && { integerKeys: () => integerKeys }),
    async bind(signal) {
      if (subquery.kind === 'exists') {
        for await (const _row of relation.rows(signal)) {
          return () => true;
        }
        return () => false;
      }
      const values: SqlValue[] = [];
      const memory = operandType
        ? workingMemory(signal)?.reserve('Subquery membership')
        : undefined;
      try {
        for await (const [value] of relation.rows(signal)) {
          const item = requireValue(value, 'Missing subquery value');
          memory?.value(item, memoryEstimateBytes.mapEntryKey);
          values.push(item);
          if (subquery.kind === 'scalar' && values.length > 1) {
            throw new SqlError(
              'CARDINALITY_VIOLATION',
              'Scalar subquery returned more than one row',
            );
          }
        }
        if (!operandType) {
          return () => values[0] ?? null;
        }
        if (canPush) {
          integerKeys = integerFilter(values, type);
          if (integerKeys?.length) {
            const filterMemory = subqueryMemory(signal, 'Subquery membership');
            filterMemory?.adjust(
              integerKeys.length * memoryEstimateBytes.integerFilterKey,
            );
          }
        }
        const negate = subquery.kind === 'NOT IN';
        if (!values.length) {
          return () => negate;
        }
        const lookup = subqueryMemory(signal, 'Subquery membership');
        const includes = prepareMembership(
          values,
          negate,
          operandType !== 'unknown' && type !== 'unknown',
          coercion,
          lookup && ((value) =>
            lookup.value(value, memoryEstimateBytes.mapEntryKey)),
        );
        return (row, operand) =>
          includes(requireValue(operand, 'Missing subquery operand')(row));
      } finally {
        memory?.release();
      }
    },
  };
}
