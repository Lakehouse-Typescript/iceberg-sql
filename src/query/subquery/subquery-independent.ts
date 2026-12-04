import { invalidArgument, SqlError } from '../../shared/errors.ts';
import {
  maximumSigned32, minimumSigned32, minimumSigned64, signed64Limit,
} from '../../values/constants.ts';
import type { Relation } from '../../query-plan/plan.ts';
import { requireValue } from '../../shared/require-value.ts';
import type {
  BoundSubquery,
  PlanQuery,
  Resolver,
  Subquery,
} from './subquery-types.ts';
import {
  checkComparable,
  compare,
  comparisonCoercion,
  equal,
  prepareMembership,
  promoteValue,
} from '../../values/values.ts';
import {
  subqueryMemory, workingMemory,
} from '../../runtime/working-memory.ts';
import {
  aggregateOrder,
  hasProjectionAggregate,
} from './subquery-expressions.ts';
import { groupingExpressions } from '../../parser/ast.ts';
import type { BinaryOp, Expr, SelectStatement } from '../../parser/ast.ts';
import type { SqlType, SqlValue } from '../../values/values.ts';
import { maxInlineMembershipValues } from './subquery-policy.ts';
import { memoryEstimateBytes } from '../../runtime/memory-estimates.ts';

function checkScalar(relation: Relation): void {
  if (relation.columns.length !== 1) {
    throw invalidArgument(
      'Scalar, IN, and quantified subqueries must return exactly one column',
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

function quantifiedComparison(
  op: BinaryOp | undefined,
  left: SqlValue,
  right: SqlValue,
  coercion: ReturnType<typeof comparisonCoercion>,
): boolean | null {
  if (left === null || right === null) {
    return null;
  }
  const first = coercion
    ? requireValue(promoteValue(left, coercion), 'Missing comparison value')
    : left;
  const second = coercion
    ? requireValue(promoteValue(right, coercion), 'Missing comparison value')
    : right;
  if (op === '=') {
    return equal(first, second);
  }
  if (op === '!=') {
    return !equal(first, second);
  }
  const order = compare(first, second);
  switch (op) {
    case '<': return order < 0;
    case '<=': return order <= 0;
    case '>': return order > 0;
    case '>=': return order >= 0;
    default: throw invalidArgument(`Unsupported quantified comparison: ${op}`);
  }
}

interface MembershipState {
  integerKeys?: (number | bigint)[] | undefined;
  membershipValues?: readonly SqlValue[] | undefined;
}

async function bindExists(
  relation: Relation,
  signal: AbortSignal | undefined,
): Promise<BoundSubquery> {
  for await (const _row of relation.rows(signal)) {
    return () => true;
  }
  return () => false;
}

async function collectSubqueryValues(
  relation: Relation,
  kind: Subquery['kind'],
  signal: AbortSignal | undefined,
  memory: ReturnType<NonNullable<ReturnType<typeof workingMemory>>['reserve']>
    | undefined,
): Promise<SqlValue[]> {
  const values: SqlValue[] = [];
  for await (const [value] of relation.rows(signal)) {
    const item = requireValue(value, 'Missing subquery value');
    memory?.value(item, memoryEstimateBytes.mapEntryKey);
    values.push(item);
    if (kind === 'scalar' && values.length > 1) {
      throw new SqlError(
        'CARDINALITY_VIOLATION',
        'Scalar subquery returned more than one row',
      );
    }
  }
  return values;
}

function bindQuantified(
  subquery: Subquery,
  values: readonly SqlValue[],
  coercion: ReturnType<typeof comparisonCoercion>,
): BoundSubquery {
  return (row, operand) => {
    const probe = requireValue(operand, 'Missing quantified operand')(row);
    let unknown = false;
    for (const value of values) {
      const match = quantifiedComparison(
        subquery.comparison, probe, value, coercion,
      );
      if (subquery.kind === 'ANY' && match === true) {
        return true;
      }
      if (subquery.kind === 'ALL' && match === false) {
        return false;
      }
      unknown ||= match === null;
    }
    return unknown ? null : subquery.kind === 'ALL';
  };
}

function bindMembership(
  subquery: Subquery,
  values: readonly SqlValue[],
  type: SqlType,
  operandType: SqlType,
  coercion: ReturnType<typeof comparisonCoercion>,
  canPush: boolean,
  state: MembershipState,
  signal: AbortSignal | undefined,
): BoundSubquery {
  if (canPush) {
    state.integerKeys = integerFilter(values, type);
    if (state.integerKeys?.length) {
      const filterMemory = subqueryMemory(signal, 'Subquery membership');
      filterMemory?.adjust(
        state.integerKeys.length * memoryEstimateBytes.integerFilterKey,
      );
    }
  }
  if (
    subquery.kind === 'IN' &&
    values.length <= maxInlineMembershipValues
  ) {
    const containsNull = values.includes(null);
    state.membershipValues = containsNull
      ? values
      : state.integerKeys ?? values;
    if (!state.integerKeys || containsNull) {
      const filterMemory = subqueryMemory(signal, 'Subquery membership');
      for (const value of values) {
        filterMemory?.value(value, memoryEstimateBytes.mapEntryKey);
      }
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
}

async function bindUncorrelated(
  subquery: Subquery,
  relation: Relation,
  type: SqlType,
  operandType: SqlType | undefined,
  coercion: ReturnType<typeof comparisonCoercion>,
  canPush: boolean,
  state: MembershipState,
  signal: AbortSignal | undefined,
): Promise<BoundSubquery> {
  if (subquery.kind === 'exists') {
    return bindExists(relation, signal);
  }
  const memory = operandType
    ? workingMemory(signal)?.reserve('Subquery membership')
    : undefined;
  try {
    const values = await collectSubqueryValues(
      relation, subquery.kind, signal, memory,
    );
    if (!operandType) {
      return () => values[0] ?? null;
    }
    if (subquery.kind === 'ALL' || subquery.kind === 'ANY') {
      return bindQuantified(subquery, values, coercion);
    }
    return bindMembership(
      subquery, values, type, operandType, coercion, canPush, state, signal,
    );
  } finally {
    memory?.release();
  }
}

export function uncorrelated(
  subquery: Subquery,
  plan: PlanQuery,
  operandType?: SqlType,
): Resolver {
  const { statement, kind } = subquery;
  const original = plan(
    statement,
    false,
    kind === 'IN' || kind === 'NOT IN' || kind === 'ALL' || kind === 'ANY',
  );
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
  const canPush = subquery.kind === 'IN' && operandType === type &&
    (type === 'bigint' || type === 'integer');
  const state: MembershipState = {};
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
    ...(canPush && { integerKeys: () => state.integerKeys }),
    ...(subquery.kind === 'IN' && {
      membershipValues: () => state.membershipValues,
    }),
    bind: (signal) => bindUncorrelated(
      subquery, relation, type, operandType, coercion, canPush, state, signal,
    ),
  };
}
