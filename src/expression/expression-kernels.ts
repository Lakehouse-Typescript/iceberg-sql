import { createExpressionKernels } from 'spark-typescript/execution';
import {
  compare, equal, isDate, isDecimal, promoteValue, truth,
} from '../values/values.ts';
import type { SqlType, SqlValue } from '../values/values.ts';

export const kernels = createExpressionKernels<
  Exclude<SqlValue, null>, SqlType
>({
  truth,
  boolean: value => truth(promoteValue(value, 'boolean')),
  promote: promoteValue,
  equal,
  compare,
  day: value => isDate(value) ? value.day : undefined,
  decimal: value => isDecimal(value) ? value : undefined,
});
