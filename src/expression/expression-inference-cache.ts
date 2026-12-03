import type { Expr } from '../parser/ast.ts';
import type { ExpressionContext } from './expression-context.ts';
import type { IcebergFieldType } from '../table-source/source.ts';
import type { SqlType } from '../values/values.ts';

interface ExpressionInferenceCache {
  readonly types: WeakMap<Expr, SqlType>;
  readonly fieldTypes: WeakMap<Expr, IcebergFieldType | undefined>;
}

const expressionInferenceCaches =
  new WeakMap<ExpressionContext, ExpressionInferenceCache>();

export function inferenceCache(context: ExpressionContext) {
  let cache = expressionInferenceCaches.get(context);
  if (!cache) {
    cache = {
      types: new WeakMap(),
      fieldTypes: new WeakMap(),
    };
    expressionInferenceCaches.set(context, cache);
  }
  return cache;
}
