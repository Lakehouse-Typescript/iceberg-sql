import { invalidArgument } from '../shared/errors.ts';
import {
  compileExpression,
  expressionType,
  findColumnAccess,
} from '../expression/expression.ts';
import type {
  Evaluate,
  ExpressionContext,
  ScopeColumn,
} from '../expression/expression.ts';
import { conjunctions } from '../query/join/join.ts';
import type { Expr } from '../parser/ast.ts';
import { refs } from '../query/subquery/subquery-expressions.ts';
import type { SqlRow, SqlType } from '../values/values.ts';

export type MergeKeys = readonly {
  column: string;
  evaluate: Evaluate;
  sourceType: SqlType;
  nullsMatch: boolean;
}[];

export function mergeKeys(
  on: Expr,
  target: readonly ScopeColumn[],
  source: readonly ScopeColumn[],
  parameters: SqlRow,
  maxStringLength?: number,
): MergeKeys {
  const context: ExpressionContext = {
    columns: source,
    parameters,
    maxStringLength,
  };
  const names = new Set<string>();
  const keys: Exclude<MergeKeys, undefined>[number][] = [];
  let incompatibleKey: {
    readonly column: string;
    readonly source: SqlType;
    readonly target: SqlType;
  } | undefined;
  const numeric = new Set<SqlType>(['integer', 'bigint', 'decimal']);
  const primitive = new Set<SqlType>([
    'integer', 'bigint', 'decimal', 'boolean', 'string', 'date', 'time',
    'binary', 'timestamp', 'timestamptz', 'double',
  ]);
  for (const term of conjunctions(on)) {
    if (
      term.type !== 'binary' ||
      (term.op !== '=' && term.op !== 'IS NOT DISTINCT FROM')
    ) {
      continue;
    }
    const sides: readonly (readonly [Expr, Expr])[] = [
      [term.left, term.right],
      [term.right, term.left],
    ];
    for (const [targetExpression, sourceExpression] of sides) {
      if (targetExpression.type !== 'ref') {
        continue;
      }
      const access = findColumnAccess(target, targetExpression);
      if (
        !access || access.path.length ||
        findColumnAccess(source, targetExpression)
      ) {
        continue;
      }
      if (!refs(sourceExpression).every((reference) =>
        findColumnAccess(source, reference) !== undefined &&
        findColumnAccess(target, reference) === undefined
      )) {
        continue;
      }
      let sourceType: SqlType;
      let evaluate: Evaluate;
      try {
        sourceType = expressionType(sourceExpression, context);
        evaluate = compileExpression(sourceExpression, context);
      } catch {
        continue;
      }
      const targetType = access.column.type;
      if (!primitive.has(targetType)) {
        continue;
      }
      if (
        sourceType !== 'unknown' &&
        sourceType !== targetType &&
        !(numeric.has(sourceType) && numeric.has(targetType))
      ) {
        incompatibleKey ??= {
          column: access.column.name,
          source: sourceType,
          target: targetType,
        };
        continue;
      }
      if (names.has(access.column.name)) {
        break;
      }
      names.add(access.column.name);
      keys.push({
        column: access.column.name,
        evaluate,
        sourceType,
        nullsMatch: term.op === 'IS NOT DISTINCT FROM',
      });
      break;
    }
  }
  if (!keys.length && incompatibleKey) {
    throw invalidArgument(
      `MERGE key ${incompatibleKey.column} cannot compare ` +
        `${incompatibleKey.source} with ${incompatibleKey.target} exactly`,
    );
  }
  return keys;
}
