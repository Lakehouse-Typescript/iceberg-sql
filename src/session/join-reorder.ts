import { SqlError } from '../shared/errors.ts';
import {
  expressionChildren, findColumnIndex,
} from '../expression/expression.ts';
import type { ScopeColumn } from '../expression/expression.ts';
import type { Expr, From } from '../parser/ast.ts';

function conjunctions(expression: Expr): Expr[] {
  if (expression.type !== 'binary' || expression.op !== 'AND') {
    return [expression];
  }
  return [
    ...conjunctions(expression.left),
    ...conjunctions(expression.right),
  ];
}

export function innerJoinsReorderable(sources: readonly From[]) {
  const joinTypes = sources.every(
    (from) =>
      !from.join ||
      (!from.join.using &&
        !from.join.natural &&
        (from.join.type === 'INNER JOIN' || from.join.type === 'CROSS JOIN')),
  );
  return {
    joinTypes,
    withoutOn: joinTypes && sources.every((from) => !from.join?.on),
  };
}

export function joinConditionsSpanInputs(
  sources: readonly From[],
  inputColumns: readonly (readonly ScopeColumn[])[],
  columns: readonly ScopeColumn[],
): boolean {
  let groupStart = 0;
  for (const [joinIndex, from] of sources.entries()) {
    if (!from.join) {
      groupStart = joinIndex;
    }
    const on = from.join?.on;
    if (!on) {
      continue;
    }
    for (const condition of conjunctions(on)) {
      const referencedInputs = new Set<number>();
      let resolved = true;
      const visit = (expression: Expr): void => {
        if (!resolved) {
          return;
        }
        if (expression.type !== 'ref') {
          expressionChildren(expression).forEach(visit);
          return;
        }
        try {
          const column = findColumnIndex(columns, expression);
          if (column < 0) {
            resolved = false;
            return;
          }
          let slot = 0;
          for (const [sourceIndex, source] of inputColumns.entries()) {
            const end = slot + source.length;
            if (column >= slot && column < end) {
              if (sourceIndex < groupStart || sourceIndex > joinIndex) {
                resolved = false;
                return;
              }
              referencedInputs.add(sourceIndex);
              return;
            }
            slot = end;
          }
          resolved = false;
        } catch (error) {
          if (error instanceof SqlError) {
            resolved = false;
            return;
          }
          throw error;
        }
      };
      visit(condition);
      if (!resolved || referencedInputs.size < 2 ||
        !referencedInputs.has(joinIndex)) {
        return false;
      }
    }
  }
  return true;
}
