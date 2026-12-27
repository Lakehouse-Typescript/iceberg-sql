/// <reference types="node" />
import { createMergeSourceIndex } from 'spark-typescript/execution/spill';
import type { MergeSourceIndex } from 'spark-typescript/execution';
import { spillPolicy } from '../../runtime/sqlite-spill.ts';

export type {
  MergeSourceIndex, MergeSourceKey, MergeSourceRow,
} from 'spark-typescript/execution';

export function createSqlMergeSourceIndex(signal
  ?: AbortSignal): Promise<MergeSourceIndex> {
  return createMergeSourceIndex(spillPolicy, signal);
}
