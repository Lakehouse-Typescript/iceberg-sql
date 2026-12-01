import type { Expr } from '../../parser/ast.ts';
import {
  expressionChildren, findColumnIndex,
} from '../../expression/expression.ts';
import type { ScopeColumn } from '../../expression/expression.ts';
import { mapBatch, transformBatches } from '../../query-plan/plan.ts';
import type { Relation, RuntimeFilters } from '../../query-plan/plan.ts';
import type { SqlRow } from '../../values/values.ts';
import { references } from './join-predicates.ts';
import {
  joinColumn,
  joinKeyGroups,
  joinValue,
  rowsFor,
} from './join-keys.ts';
import { joinRelations } from './join-relation.ts';
import { requireValue } from '../../shared/require-value.ts';

const maxInputsForCostBasedJoinOrder = 8;

type InnerJoinPlan = {
  readonly sources: bigint;
  readonly estimatedRows?: number | undefined;
} & (
  | { readonly kind: 'input'; readonly relation: Relation }
  | {
      readonly kind: 'join';
      readonly left: InnerJoinPlan;
      readonly right: InnerJoinPlan;
    }
);

type InnerJoinInput = Extract<InnerJoinPlan, { kind: 'input' }>;

interface JoinColumn {
  readonly column: ScopeColumn;
  readonly source: bigint;
}

type JoinKey = readonly [JoinColumn, JoinColumn];

interface JoinCondition {
  readonly expression: Expr;
  readonly sources: bigint;
  readonly columns: readonly JoinColumn[];
  readonly key: JoinKey | undefined;
}

function bindJoinConditions(
  inputs: readonly InnerJoinInput[],
  conditions: readonly Expr[],
): JoinCondition[] {
  const scope = inputs.flatMap(({ relation }) => relation.columns);
  const sourceBySlot = inputs.flatMap(({ relation, sources }) =>
    relation.columns.map(() => sources),
  );
  const bound: JoinCondition[] = [];
  for (const expression of conditions) {
    if (!Number.isFinite(references(expression))) {
      continue;
    }
    const columns: JoinColumn[] = [];
    let sources = 0n;
    const bind = (part: Expr): boolean => {
      if (part.type !== 'ref') {
        return expressionChildren(part).every(bind);
      }
      const slot = findColumnIndex(scope, part);
      if (slot === -1) {
        return false;
      }
      const source = requireValue(sourceBySlot[slot], 'Missing join source');
      sources |= source;
      columns.push({ column: joinColumn(scope, slot), source });
      return true;
    };
    if (!bind(expression) || (sources & (sources - 1n)) === 0n) {
      continue;
    }
    const [leftColumn, rightColumn] = columns;
    const key: JoinKey | undefined =
      expression.type === 'binary' &&
      expression.op === '=' &&
      expression.left.type === 'ref' &&
      expression.right.type === 'ref' &&
      leftColumn &&
      rightColumn &&
      leftColumn.column.type !== 'unknown' &&
      rightColumn.column.type !== 'unknown'
        ? [leftColumn, rightColumn]
        : undefined;
    bound.push({ expression, sources, columns, key });
  }
  return bound;
}

function estimateBoundJoin(
  left: InnerJoinPlan,
  right: InnerJoinPlan,
  keys: readonly JoinKey[],
): {
  estimatedRows: number;
  hasKeys: boolean;
} {
  const leftRows = rowsFor(left);
  const rightRows = rowsFor(right);
  let groups = 1;
  let hasKeys = false;
  for (const [leftKey, rightKey] of keys) {
    if (leftKey.source & left.sources && rightKey.source & right.sources) {
      groups = Math.max(
        groups,
        joinKeyGroups(leftKey.column, rightKey.column, leftRows, rightRows),
      );
      hasKeys = true;
    } else if (
      rightKey.source & left.sources && leftKey.source & right.sources
    ) {
      groups = Math.max(
        groups,
        joinKeyGroups(rightKey.column, leftKey.column, leftRows, rightRows),
      );
      hasKeys = true;
    }
  }
  return { estimatedRows: (leftRows * rightRows) / groups, hasKeys };
}

interface JoinChoice {
  readonly plan: InnerJoinPlan;
  readonly cost: number;
  readonly cartesianJoins: number;
}

function costBasedJoin(
  inputs: readonly InnerJoinInput[],
  keys: readonly JoinKey[],
): InnerJoinPlan {
  const size = 1 << inputs.length;
  const choices = new Array<JoinChoice>(size);
  for (const [index, input] of inputs.entries()) {
    choices[1 << index] = { plan: input, cost: 0, cartesianJoins: 0 };
  }
  for (let set = 1; set < size; set++) {
    if (choices[set]) {
      continue;
    }
    let best: JoinChoice | undefined;
    for (let subset = (set - 1) & set; subset; subset = (subset - 1) & set) {
      const other = set ^ subset;
      if (subset > other) {
        continue;
      }
      const leftChoice = requireValue(
        choices[subset],
        'Missing left join plan',
      );
      const rightChoice = requireValue(
        choices[other],
        'Missing right join plan',
      );
      const { plan: left } = leftChoice;
      const { plan: right } = rightChoice;
      const { estimatedRows, hasKeys } = estimateBoundJoin(left, right, keys);
      const cartesianJoins =
        leftChoice.cartesianJoins +
        rightChoice.cartesianJoins +
        Number(!hasKeys);
      const cost =
        leftChoice.cost +
        rightChoice.cost +
        estimatedRows +
        Math.min(rowsFor(left), rowsFor(right));
      if (
        best &&
        (cartesianJoins > best.cartesianJoins ||
          (cartesianJoins === best.cartesianJoins && cost >= best.cost))
      ) {
        continue;
      }
      best = {
        plan: {
          kind: 'join',
          left,
          right,
          sources: left.sources | right.sources,
          estimatedRows,
        },
        cost,
        cartesianJoins,
      };
    }
    choices[set] = requireValue(best, 'No join plan for the input set');
  }
  return requireValue(choices[size - 1], 'Missing selected join plan').plan;
}

function greedyJoin(
  inputs: readonly InnerJoinInput[],
  keys: readonly JoinKey[],
): InnerJoinPlan {
  const remaining = [...inputs].sort(
    (leftInput, rightInput) => rowsFor(leftInput) - rowsFor(rightInput),
  );
  let result: InnerJoinPlan = requireValue(
    remaining.shift(),
    'Missing join input',
  );
  while (remaining.length) {
    let bestIndex = 0;
    let bestCost = Infinity;
    let foundJoin = false;
    for (const [index, next] of remaining.entries()) {
      const { estimatedRows: cost, hasKeys } = estimateBoundJoin(
        result,
        next,
        keys,
      );
      if (foundJoin && !hasKeys) {
        continue;
      }
      if ((!foundJoin && hasKeys) || cost < bestCost) {
        bestIndex = index;
        bestCost = cost;
        foundJoin = hasKeys;
      }
    }
    const next = requireValue(
      remaining.splice(bestIndex, 1)[0],
      'Missing next join input',
    );
    const { estimatedRows } = estimateBoundJoin(result, next, keys);
    result = {
      kind: 'join',
      left: result,
      right: next,
      sources: result.sources | next.sources,
      estimatedRows: Math.max(0, estimatedRows),
    };
  }
  return result;
}

function lowerInnerJoin(
  plan: InnerJoinPlan,
  conditions: readonly JoinCondition[],
  parameters: SqlRow,
  required?: ReadonlySet<ScopeColumn>,
  maxStringLength?: number,
): Relation {
  if (plan.kind === 'input') {
    return plan.relation;
  }
  const { left, right } = plan;
  const tests: Expr[] = [];
  const needed = required && new Set(required);
  for (const { expression, sources, columns } of conditions) {
    if (
      (sources & plan.sources) !== sources ||
      !(sources & left.sources) ||
      !(sources & right.sources)
    ) {
      continue;
    }
    tests.push(expression);
    if (needed) {
      for (const { column } of columns) {
        needed.add(column);
      }
    }
  }
  return joinRelations(
    lowerInnerJoin(left, conditions, parameters, needed, maxStringLength),
    lowerInnerJoin(right, conditions, parameters, needed, maxStringLength),
    'INNER JOIN',
    tests,
    parameters,
    undefined,
    required,
    maxStringLength,
  );
}

export function joinInnerInputs(
  inputs: readonly Relation[],
  conditions: readonly Expr[],
  parameters: SqlRow,
  preserveColumnOrder = true,
  required?: ReadonlySet<ScopeColumn>,
  maxStringLength?: number,
): Relation {
  const leaves = inputs.map(
    (relation, index): InnerJoinInput => ({
      kind: 'input',
      relation,
      sources: 1n << BigInt(index),
      estimatedRows: relation.estimatedRows,
    }),
  );
  const bound = bindJoinConditions(leaves, conditions);
  const keys = bound.flatMap(({ key }) => (key ? [key] : []));
  const result =
    leaves.length <= maxInputsForCostBasedJoinOrder
      ? lowerInnerJoin(
          costBasedJoin(leaves, keys),
          bound,
          parameters,
          required,
          maxStringLength,
        )
      : lowerInnerJoin(
          greedyJoin(leaves, keys), bound, parameters, undefined,
          maxStringLength,
        );
  if (!preserveColumnOrder) {
    return result;
  }
  const columns = inputs.flatMap((input) => input.columns);
  const order = columns.map((column) => result.columns.indexOf(column));
  if (order.every((index, natural) => index === natural)) {
    return result;
  }
  const project = (row: SqlRow) =>
    order.map((index) => joinValue(row, index));
  const remap = (filter?: RuntimeFilters) =>
    filter?.map((entry) => ({
      ...entry,
      column: requireValue(order[entry.column], 'Missing join filter column'),
    }));
  const batches = result.batches;
  return {
    columns,
    estimatedRows: result.estimatedRows,
    plan: result.plan,
    supportsRuntimeFilter: result.supportsRuntimeFilter,
    ...(batches && {
      batches: (signal?: AbortSignal, filter?: RuntimeFilters) =>
        transformBatches(
          batches.call(result, signal, remap(filter)),
          (batch) => mapBatch(batch, project, signal),
          signal,
        ),
    }),
    async *rows(signal, filter) {
      for await (const row of result.rows(signal, remap(filter))) {
        yield project(row);
      }
    },
  };
}
