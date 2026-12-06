import { invalidArgument } from '../../shared/errors.ts';
import { maximumDecimalPrecision } from '../../values/constants.ts';
import type { Expr, Join } from '../../parser/ast.ts';
import { columnIndex } from '../../expression/expression.ts';
import type { ScopeColumn } from '../../expression/expression.ts';
import {
  checkComparable,
  comparisonCoercion,
  mergeTypes,
  promoteValue,
} from '../../values/values.ts';
import type { SqlRow } from '../../values/values.ts';
import { decimalScale } from '../../query-plan/output-column.ts';
import {
  decimalTypeName,
} from '../../values/decimal-type.ts';
import { joinColumn, joinValue } from './join-keys.ts';
import {
  hasDuplicateIdentifiers,
  identifierKey,
} from '../../parser/identifiers.ts';
import {
  isLeftOnlyJoin,
  nullExtendsLeftInput,
  nullExtendsRightInput,
} from './join-type.ts';

export interface NamedJoinColumns {
  readonly names: readonly string[];
  readonly pairs: readonly [number, number][];
  readonly columns: readonly ScopeColumn[];
  project(row: SqlRow): SqlRow;
}

function fullJoinKey(left: ScopeColumn, right: ScopeColumn): ScopeColumn {
  let nullable: boolean | undefined;
  if (left.nullable === false && right.nullable === false) {
    nullable = false;
  } else if (left.nullable === true || right.nullable === true) {
    nullable = true;
  }
  const type =
    comparisonCoercion([left.type, right.type]) ??
    mergeTypes(left.type, right.type);
  if (type === 'double') {
    return {
      name: left.name,
      type,
      ...(nullable !== undefined && { nullable }),
      icebergType:
        left.icebergType === 'float' && right.icebergType === 'float'
          ? 'float'
          : 'double',
    };
  }
  const leftScale = decimalScale(left.icebergType);
  const rightScale = decimalScale(right.icebergType);
  if (
    type === 'decimal' &&
    (leftScale !== undefined || rightScale !== undefined)
  ) {
    const merged = {
      precision: maximumDecimalPrecision,
      scale: Math.max(leftScale ?? 0, rightScale ?? 0),
    };
    return {
      name: left.name,
      type,
      ...(nullable !== undefined && { nullable }),
      icebergType: decimalTypeName(merged),
    };
  }
  const storage =
    right.type === type &&
    (left.type !== type || right.icebergType === `${type}_ns`)
      ? right
      : left;
  return {
    name: left.name,
    type,
    ...(nullable !== undefined && { nullable }),
    icebergType: storage.icebergType,
    icebergFieldType: storage.icebergFieldType,
  };
}

export function namedJoinColumns(
  left: readonly ScopeColumn[],
  right: readonly ScopeColumn[],
  join: Join,
): NamedJoinColumns | undefined {
  if (!join.using && !join.natural) {
    return;
  }
  const common = new Set(
    right
      .filter((column) => !column.qualifiedOnly)
      .map(({ name }) => identifierKey(name)),
  );
  const names = join.using?.map(({ name }) => name) ?? [
    ...new Set(
      left
        .filter(
          (column) =>
            !column.qualifiedOnly && common.has(identifierKey(column.name)),
        )
        .map(({ name }) => name),
    ),
  ];
  if (hasDuplicateIdentifiers(names)) {
    throw invalidArgument('Duplicate column in JOIN USING');
  }
  if (!names.length) {
    return;
  }

  const pairs = names.map((name): [number, number] => {
    const reference: Expr = { type: 'ref', name };
    const pair: [number, number] = [
      columnIndex(left, reference),
      columnIndex(right, reference),
    ];
    const leftType = joinColumn(left, pair[0]).type;
    const rightType = joinColumn(right, pair[1]).type;
    const numeric = new Set(['integer', 'bigint', 'decimal', 'double']);
    if (
      (leftType === 'string' && numeric.has(rightType)) ||
      (rightType === 'string' && numeric.has(leftType))
    ) {
      throw invalidArgument(
        `Values are not comparable: ${leftType}, ${rightType}`,
      );
    }
    checkComparable(leftType, rightType);
    return pair;
  });
  if (isLeftOnlyJoin(join.type)) {
    return {
      names,
      pairs,
      columns: left,
      project: (row) => left.map((_column, index) => joinValue(row, index)),
    };
  }
  const full = join.type === 'FULL JOIN';
  const fromRight = join.type === 'RIGHT JOIN';
  const sources = [...left, ...right];
  const nullExtend = (slot: number, column: ScopeColumn): ScopeColumn => {
    const rightSide = slot >= left.length;
    const nullable = rightSide
      ? nullExtendsRightInput(join.type)
      : nullExtendsLeftInput(join.type);
    return nullable
      ? {
          ...column,
          nullable: true,
          joinInputNullable: column.joinInputNullable ?? column.nullable,
        }
      : column;
  };
  const slots = pairs.map(([a, b]): [number, number] => [a, left.length + b]);
  const keySlots = new Set(slots.flat());
  const retained = [
    ...slots.flatMap(([a, b]) =>
      (full ? [a, b] : [fromRight ? a : b]).filter(
        (slot) => joinColumn(sources, slot).qualifier !== undefined,
      ),
    ),
    ...sources.flatMap((_column, slot) => (keySlots.has(slot) ? [] : [slot])),
  ];
  const keys = slots.map(([a, b]) =>
    full
      ? fullJoinKey(joinColumn(sources, a), joinColumn(sources, b))
      : joinColumn(sources, fromRight ? b : a),
  );
  return {
    names,
    pairs,
    columns: [
      ...keys,
      ...retained.map((slot) => {
        const column = joinColumn(sources, slot);
        const output = nullExtend(slot, column);
        return keySlots.has(slot)
          ? { ...output, qualifiedOnly: true }
          : output;
      }),
    ],
    project: (row) => [
      ...slots.map(([a, b], i) =>
        full
          ? promoteValue(
              joinValue(row, a) ?? joinValue(row, b),
              joinColumn(keys, i).type,
            )
          : joinValue(row, fromRight ? b : a),
      ),
      ...retained.map((slot) => joinValue(row, slot)),
    ],
  };
}
