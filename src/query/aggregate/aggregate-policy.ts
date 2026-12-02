/** Internal thresholds that select column aggregate execution strategies. */
export const maxGroupingExpressions = 64;
export const maxGroupingSets = 4_096;
export const maxCompactGroupKeyColumns = 2;
export const maxCompactGroupColumns = 4;
export const maxParallelAggregationEstimate = 32_768;
export const maxColumnPartitionGroups = 32_768;
export const maxOrderedGroupsForPartitionResult = 32_768;
export const maxGroupedCountPartitionGroups = 131_072;
export const defaultStringDistinctEstimate = 128;
