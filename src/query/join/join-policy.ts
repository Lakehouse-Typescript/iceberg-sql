/** Internal size and selectivity settings for join planning and filters. */
export const defaultEstimatedJoinRows = 100_000;
export const standardRuntimeFilterKeyCap = 262_144;
export const smallIndexKeyCap = 32_768;
export const narrowScanRuntimeFilterKeyCap = 400_000;
export const maxGroupedCountMapEntries = 524_288;
export const narrowScanKeyDivisor = 3;
export const standardFilterKeyDivisor = 6;
export const smallIndexKeyDivisor = 3;
export const maxNarrowScanKeyColumns = 2;
export const maxRuntimeFilterSelectivity = 1;
