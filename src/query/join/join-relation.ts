import type { Expr, Join, JoinType } from '../../parser/ast.ts';
import {
  compileExpression,
  compilePredicate,
  expressionReferences,
  expressionType,
  findColumnIndex,
} from '../../expression/expression.ts';
import type { Evaluate, ScopeColumn } from '../../expression/expression.ts';
import { comparisonCoercion } from '../../values/values.ts';
import type { SqlRow } from '../../values/values.ts';
import type { Relation } from '../../query-plan/plan.ts';
import { profiled } from '../../runtime/profile.ts';
import { conjunctions } from './join-predicates.ts';
import {
  estimateJoin,
  joinColumn,
  joinValue,
  keyExpressionsFor,
  keysFor,
  rowsFor,
} from './join-keys.ts';
import { namedJoinColumns } from './join-output.ts';
import type { NamedJoinColumns } from './join-output.ts';
import { countLeftJoin } from './join-count.ts';
import { executeJoin } from './join-execution.ts';
import {
  isLeftOnlyJoin,
  nullExtendsLeftInput,
  nullExtendsRightInput,
} from './join-type.ts';

const unpreservedJoinBuildCostRatio = 4;

export function explicitJoin(
  left: Relation,
  right: Relation,
  join: Join,
  parameters: SqlRow,
  required?: ReadonlySet<ScopeColumn>,
  maxStringLength?: number,
): Relation {
  return joinRelations(
    left,
    right,
    join.type,
    conjunctions(join.on),
    parameters,
    namedJoinColumns(left.columns, right.columns, join),
    required,
    maxStringLength,
  );
}

function joinConditions(
  left: Relation,
  right: Relation,
  named: NamedJoinColumns | undefined,
  input: readonly ScopeColumn[],
  conditions: readonly Expr[],
  parameters: SqlRow,
  maxStringLength?: number,
) {
  const keys = named
    ? named.pairs.filter(
        ([a, b]) =>
          joinColumn(left.columns, a).type !== 'unknown' &&
          joinColumn(right.columns, b).type !== 'unknown',
      )
    : keysFor(left, right, conditions);
  const leftContext = {
    columns: left.columns, parameters, maxStringLength,
  };
  const rightContext = {
    columns: right.columns, parameters, maxStringLength,
  };
  const keyExpressions = named
    ? []
    : keyExpressionsFor(left, right, conditions).flatMap((key) => {
        const leftType = expressionType(key.left, leftContext);
        const rightType = expressionType(key.right, rightContext);
        return leftType === 'unknown' || rightType === 'unknown'
          ? []
          : [{
              ...key,
              coercion: comparisonCoercion([leftType, rightType]),
            }];
      });
  const hasExpressionKey = keyExpressions.some(
    ({ left, right, nullsMatch }) =>
      nullsMatch || left.type !== 'ref' || right.type !== 'ref',
  );
  const leftKeyExpressions = hasExpressionKey
    ? keyExpressions.map(({ left }) => compileExpression(left, leftContext))
    : undefined;
  const rightKeyExpressions = hasExpressionKey
    ? keyExpressions.map(({ right }) => compileExpression(right, rightContext))
    : undefined;
  const expressionCoercions = hasExpressionKey
    ? keyExpressions.map(({ coercion }) => coercion)
    : undefined;
  const residual: Expr[] = [];
  const predicates = conditions.flatMap((condition) => {
    const evaluate = compilePredicate(condition, {
      columns: input, parameters, maxStringLength,
    });
    const [pair] = named ? [] : keysFor(left, right, [condition]);
    if (pair) {
      const [a, b] = pair;
      const type = joinColumn(left.columns, a).type;
      if (
        (type === 'bigint' || type === 'integer') &&
        type === joinColumn(right.columns, b).type
      ) {
        return [];
      }
    }
    residual.push(condition);
    return [evaluate];
  });
  const types = keys.map(([a, b]) => {
    const leftType = joinColumn(left.columns, a).type;
    const rightType = joinColumn(right.columns, b).type;
    return leftType === rightType
      ? undefined
      : comparisonCoercion([leftType, rightType]);
  });
  return {
    keys,
    residual,
    predicates,
    leftKeyExpressions,
    rightKeyExpressions,
    keyNullsMatch: hasExpressionKey
      ? keyExpressions.map(({ nullsMatch }) => nullsMatch ?? false)
      : undefined,
    expressionCoercions,
    coercions: types.some(Boolean) ? types : undefined,
  };
}

function predicateInputSlots(
  expressions: readonly Expr[],
  columns: readonly ScopeColumn[],
): number[] | undefined {
  const slots = new Set<number>();
  let complete = true;
  for (const expression of expressions) {
    for (const reference of expressionReferences(expression)) {
      const slot = findColumnIndex(columns, reference);
      if (slot < 0) {
        complete = false;
      } else {
        slots.add(slot);
      }
    }
  }
  return complete ? [...slots] : undefined;
}

function projection(
  type: JoinType,
  leftWidth: number,
  columns: readonly ScopeColumn[],
  named: NamedJoinColumns | undefined,
  required?: ReadonlySet<ScopeColumn>,
) {
  const leftOnly = isLeftOnlyJoin(type);
  const output = leftOnly ? columns.slice(0, leftWidth) : columns;
  const retained =
    required &&
    output.flatMap((column, position) =>
      required.has(column) ? [position] : [],
    );
  let kept = retained;
  if (leftOnly) {
    kept ??= output.map((_column, position) => position);
  } else if (retained?.length === columns.length) {
    kept = undefined;
  }
  const leftSlots = kept?.filter((slot) => slot < leftWidth) ?? [];
  const rightSlots =
    kept
      ?.filter((slot) => slot >= leftWidth)
      .map((slot) => slot - leftWidth) ?? [];
  const visible = leftOnly
    ? leftSlots.map((position) => joinColumn(columns, position))
    : kept?.map((position) => joinColumn(columns, position)) ?? columns;
  const nullable = visible.map((column, index) => {
    const position = kept?.[index] ?? index;
    const nullExtended = position < leftWidth
      ? nullExtendsLeftInput(type)
      : nullExtendsRightInput(type);
    return nullExtended
      ? {
          ...column,
          nullable: true,
          joinInputNullable: column.joinInputNullable ?? column.nullable,
        }
      : column;
  });
  const project = leftOnly
    ? (row: SqlRow) => leftSlots.map((position) => joinValue(row, position))
    : named?.project ??
      (kept
        ? (row: SqlRow) => kept.map((position) => joinValue(row, position))
        : (row: SqlRow) => row);
  return { kept, leftSlots, rightSlots, visible: nullable, project };
}

function preferRightBuild(
  left: number,
  right: number,
  preserveLeft: boolean,
  preserveRight: boolean,
): boolean {
  if (preserveLeft && !preserveRight) {
    return right <= left * unpreservedJoinBuildCostRatio;
  }
  if (preserveRight && !preserveLeft) {
    return right * unpreservedJoinBuildCostRatio < left;
  }
  return right <= left;
}

function supportsRuntimeJoinFilters(
  type: JoinType,
  named: NamedJoinColumns | undefined,
  expressionKeys: readonly Evaluate[] | undefined,
  left: Relation,
  right: Relation,
): boolean {
  return (
    (type === 'INNER JOIN' || type === 'CROSS JOIN') &&
    !named &&
    !expressionKeys &&
    Boolean(left.supportsRuntimeFilter || right.supportsRuntimeFilter)
  );
}

function leftJoinCount(
  type: JoinType,
  named: NamedJoinColumns | undefined,
  expressionKeys: readonly Evaluate[] | undefined,
  key: readonly [number, number] | undefined,
  keys: readonly [number, number][],
  left: Relation,
  right: Relation,
  residual: readonly Expr[],
  parameters: SqlRow,
  maxStringLength?: number,
) {
  if (type !== 'LEFT JOIN' || named || expressionKeys || !key ||
    keys.length !== 1) {
    return;
  }
  return countLeftJoin(
    left,
    right,
    [key[0], key[1]],
    residual,
    parameters,
    maxStringLength,
  );
}

export function joinRelations(
  left: Relation,
  right: Relation,
  type: JoinType,
  conditions: readonly Expr[],
  parameters: SqlRow,
  named?: NamedJoinColumns,
  required?: ReadonlySet<ScopeColumn>,
  maxStringLength?: number,
): Relation {
  const input = [...left.columns, ...right.columns];
  const {
    keys,
    residual,
    predicates,
    coercions,
    leftKeyExpressions,
    rightKeyExpressions,
    keyNullsMatch,
    expressionCoercions,
  } = joinConditions(
    left,
    right,
    named,
    input,
    conditions,
    parameters,
    maxStringLength,
  );
  const { kept, leftSlots, rightSlots, visible, project } = projection(
    type,
    left.columns.length,
    input,
    named,
    required,
  );
  const leftOnly = isLeftOnlyJoin(type);
  const preserveLeft = type === 'LEFT JOIN' || type === 'FULL JOIN' ||
    leftOnly;
  const preserveRight = type === 'RIGHT JOIN' || type === 'FULL JOIN';
  const leftSize = rowsFor(left);
  const rightSize = rowsFor(right);
  const defaultBuildRight = leftOnly || preferRightBuild(
    leftSize,
    rightSize,
    preserveLeft,
    preserveRight,
  );
  const reusableRows = !named && (
    !kept ||
    (kept.some((slot) => slot < left.columns.length) &&
      kept.some((slot) => slot >= left.columns.length))
  );
  const canPropagate = supportsRuntimeJoinFilters(
    type, named, leftKeyExpressions, left, right,
  );
  const [key] = keys;
  const leftJoinCounts = leftJoinCount(
    type,
    named,
    leftKeyExpressions,
    key,
    keys,
    left,
    right,
    residual,
    parameters,
    maxStringLength,
  );
  const execution = executeJoin({
    left,
    right,
    type,
    keys,
    leftKeys: keys.map(([index]) => index),
    rightKeys: keys.map(([, index]) => index),
    coercions,
    leftKeyExpressions,
    rightKeyExpressions,
    keyNullsMatch,
    expressionCoercions,
    predicates,
    predicateSlots: predicateInputSlots(residual, input),
    named,
    kept,
    project,
    leftSlots,
    rightSlots,
    preserveLeft,
    preserveRight,
    defaultBuildRight,
    canPropagate,
  });
  return profiled({
    columns: leftOnly ? visible : named?.columns ?? visible,
    reusableRows,
    estimatedRows: Math.max(
      leftOnly
        ? Math.min(estimateJoin(left, right, keys), leftSize)
        : estimateJoin(left, right, keys),
      preserveLeft ? leftSize : 0,
      preserveRight ? rightSize : 0,
    ),
    supportsRuntimeFilter: canPropagate,
    ...(leftJoinCounts && { leftJoinCounts }),
    plan: {
      operator: keys.length || leftKeyExpressions?.length
        ? 'HashJoin'
        : 'NestedLoopJoin',
      detail: named ? `${type} USING (${named.names.join(', ')})` : type,
      inputs: [left.plan, right.plan],
    },
    ...execution,
  });
}
