import type { SpillPolicy } from 'spark-typescript/execution/spill';
import { SqlError } from '../shared/errors.ts';
import type { SqlValue } from '../values/values.ts';
import { SqlLimitError } from './limits.ts';
import {
  aggregateSpillLimit, joinSpillLimit, sortSpillLimit, workingMemory,
} from './working-memory.ts';

export { findSpillRuntime } from 'spark-typescript/execution/spill';

const limits = {
  Aggregate: aggregateSpillLimit,
  Join: joinSpillLimit,
  Sort: sortSpillLimit,
};

export const spillPolicy: SpillPolicy<SqlValue> = {
  workingMemory,
  limit: (operator, signal) => limits[operator](signal),
  error: (code, message) => new SqlError(code, message),
  exceeded: (name, limit, actual, message, operator) =>
    new SqlLimitError(name, limit, actual, message, operator),
};
