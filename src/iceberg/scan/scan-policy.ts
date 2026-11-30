/** Batching and collection limits for Iceberg scans. */
export const icebergScanBatchSize = 1_024;
export const maxCollectedPartitionRows = 262_144;
export const maxCollectedPartitionBytes = 24 * 1024 * 1024;

export const scanEstimate = Object.freeze({
  unknownEqualitySelectivity: 0.25,
  unknownInListDistinctValues: 8,
  rangePredicateSelectivity: 0.33,
  nullPredicateSelectivity: 0.05,
  maxSelectivity: 1,
  maxCollectedColumns: 8,
  maxPartitionCollectionSelectivity: 0.2,
  maxPartitionCollectionCells: 2_800_000,
});
