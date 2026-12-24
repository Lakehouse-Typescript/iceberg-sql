/** Internal size and selectivity settings for join planning and filters. */
export const defaultEstimatedJoinRows = 100_000;
export const maxGroupedCountMapEntries = 524_288;
export const maxRuntimeFilterSelectivity = 1;
export {
  maxNarrowScanKeyColumns, smallIndexKeyCap, standardRuntimeFilterKeyCap,
} from 'spark-typescript/execution';
