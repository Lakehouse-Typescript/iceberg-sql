import { invalidArgument, SqlError } from '../../shared/errors.ts';
import { signed64Bits } from '../../values/constants.ts';
import {
  maxGroupingExpressions,
  maxGroupingSets,
} from './aggregate-policy.ts';
import {
  expressionChildren,
  expressionKey,
  isAggregate,
} from '../../expression/expression.ts';
import type {
  ExpressionContext, ScopeColumn,
} from '../../expression/expression.ts';
import { isGroupingClause } from '../../parser/ast.ts';
import type { Expr, GroupBy, GroupingItem } from '../../parser/ast.ts';
import { requireValue } from '../../shared/require-value.ts';
import type { SqlRow } from '../../values/values.ts';

interface Expansion {
  readonly count: bigint;
  masks(): Iterable<bigint, unknown, unknown>;
}

export interface GroupingPlan {
  readonly keys: readonly Expr[];
  readonly positions: ReadonlyMap<string, number>;
  readonly visibleKeyCount: number;
  readonly sets?: Expansion | undefined;
  readonly emptySetMask?: bigint | undefined;
}

export function groupingBit(width: number, position: number): bigint {
  return 1n << BigInt(width - position - 1);
}

function product(parts: readonly Expansion[]): Expansion {
  return {
    count: parts.reduce((total, part) => total * part.count, 1n),
    *masks() {
      const [first] = parts;
      if (!first) {
        yield 0n;
        return;
      }
      const stack = [
        { iterator: first.masks()[Symbol.iterator](), prefix: 0n },
      ];
      for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
        const next = frame.iterator.next();
        if (next.done) {
          stack.pop();
        } else {
          const prefix = frame.prefix | next.value;
          const part = parts[stack.length];
          if (part) {
            stack.push({ iterator: part.masks()[Symbol.iterator](), prefix });
          } else {
            yield prefix;
          }
        }
      }
    },
  };
}

function alternatives(parts: readonly Expansion[]): Expansion {
  return {
    count: parts.reduce((total, part) => total + part.count, 0n),
    *masks() {
      for (const part of parts) {
        yield* part.masks();
      }
    },
  };
}

const emptySet: Expansion = {
  count: 1n,
  *masks() {
    yield 0n;
  },
};

export function groupingPlan(
  group: GroupBy | undefined,
  columns: readonly ScopeColumn[],
  resolve: (expression: Expr) => Expr,
): GroupingPlan {
  const keys: Expr[] = [];
  const positions = new Map<string, number>();
  let analytics = false;
  let groupingWidth = 0;
  const add = (expression: Expr): number => {
    const resolved = resolve(expression);
    const key = expressionKey(resolved, columns);
    const previous = positions.get(key);
    if (previous !== undefined) {
      return previous;
    }
    const index = keys.length;
    keys.push(resolved);
    positions.set(key, index);
    return index;
  };
  const compile = (item: GroupingItem): Expansion => {
    if (!isGroupingClause(item)) {
      const position = add(item);
      return {
        count: 1n,
        *masks() {
          yield groupingBit(groupingWidth, position);
        },
      };
    }
    const parts = item.items.map(compile);
    if (item.type === 'grouping-tuple') {
      return product(parts);
    }
    analytics = true;
    if (item.type === 'grouping-sets') {
      return alternatives(parts);
    }
    if (item.type === 'cube') {
      return product(parts.map((part) => alternatives([part, emptySet])));
    }
    const count = parts.reduce(
      ({ size, total }, part) => ({
        size: size * part.count,
        total: total + size * part.count,
      }),
      { size: 1n, total: 1n },
    ).total;
    return {
      count,
      *masks() {
        for (let length = parts.length; length >= 0; length--) {
          yield* product(parts.slice(0, length)).masks();
        }
      },
    };
  };
  group?.columns?.forEach(add);
  const parts = group?.items.map(compile) ?? [];
  groupingWidth = keys.length;
  group?.correlationKeys?.forEach(add);
  if (analytics && groupingWidth > maxGroupingExpressions) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      `Grouping sets support at most ${maxGroupingExpressions} ` +
        'grouping expressions',
    );
  }
  const expanded = analytics ? product(parts) : undefined;
  if (expanded && expanded.count > BigInt(maxGroupingSets)) {
    throw new SqlError(
      'UNSUPPORTED_FEATURE',
      `Grouping sets support at most ${maxGroupingSets} generated sets`,
    );
  }
  let hasEmptySet = false;
  if (expanded) {
    for (const mask of expanded.masks()) {
      if (mask === 0n) {
        hasEmptySet = true;
        break;
      }
    }
  }
  const sets = expanded
    ? {
      count: expanded.count,
      *masks() {
        yield* expanded.masks();
      },
    }
    : undefined;
  return {
    keys,
    positions,
    visibleKeyCount: groupingWidth,
    sets,
    ...(hasEmptySet && { emptySetMask: 0n }),
  };
}

export function groupingIndicator(expression: Expr): boolean {
  return (
    expression.type === 'call' &&
    (expression.function.name === 'grouping' ||
      expression.function.name === 'grouping_id')
  );
}

export function bindGroupingOutputs(
  group: GroupingPlan,
  expressions: readonly Expr[],
  context: ExpressionContext,
  offset: number,
  resolve: (expression: Expr) => Expr,
): ExpressionContext {
  const computed = new Map(context.computed);
  const width = group.visibleKeyCount;
  const maskSlot = offset + group.keys.length;
  const readMask = (row: SqlRow) => {
    const mask = row[maskSlot];
    if (typeof mask !== 'bigint') {
      throw new SqlError('INTERNAL_ERROR', 'Missing grouping mask');
    }
    return mask;
  };
  function visit(expression: Expr): void {
    if (computed.has(expression) || isAggregate(expression)) {
      return;
    }
    if (expression.type === 'call' && groupingIndicator(expression)) {
      const name = expression.function.name;
      const single = name === 'grouping';
      if (
        expression.over ||
        expression.filter ||
        expression.distinct ||
        expression.ignoreNulls !== undefined ||
        (single && expression.args.length !== 1)
      ) {
        throw invalidArgument(`Invalid arguments for ${name.toUpperCase()}`);
      }
      const indexes = expression.args.map((argument) =>
        group.positions.get(
          expressionKey(resolve(argument), context.columns),
        ),
      );
      if (single) {
        const index = indexes[0];
        if (index === undefined) {
          throw invalidArgument(
            'GROUPING argument must be a grouping expression',
          );
        }
        const mask = groupingBit(width, index);
        computed.set(expression, (row) =>
          (readMask(row) & mask) !== 0n ? 1 : 0,
        );
      } else {
        if (
          indexes.length &&
          (indexes.length !== width ||
            indexes.some((position, index) => position !== index))
        ) {
          throw invalidArgument(
            'GROUPING_ID arguments must match the grouping expressions ' +
              'in order',
          );
        }
        computed.set(expression, (row) =>
          BigInt.asIntN(signed64Bits, readMask(row)),
        );
      }
      return;
    }
    const index = group.positions.get(
      expressionKey(expression, context.columns),
    );
    if (index !== undefined) {
      computed.set(expression, (row) =>
        requireValue(row[offset + index], 'Missing grouping key'),
      );
      return;
    }
    for (const child of expressionChildren(expression)) {
      visit(child);
    }
  }
  expressions.forEach(visit);
  return { ...context, computed };
}
