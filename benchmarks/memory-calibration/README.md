# Working-memory calibration

Measure the estimated working memory reported by `EXPLAIN ANALYZE` alongside
the process high-water RSS for representative operator paths. Run on Linux:

```sh
node --experimental-strip-types benchmarks/memory-calibration/run.ts \
  --rows 100000,300000 --repeat 3 \
  --output .benchmark/memory-calibration/report.json
```

The generated providers yield rows a batch at a time, keeping fixture memory
focused on the active batches. Each sample runs in a fresh Node process.
The suite covers a grouped factorized join, a partitioned window, and a
correlated `EXISTS` cache. The suite runs each path in unbudgeted and budgeted
modes.

For the grouped join, the query planner selects the factorized aggregation path
in unbudgeted mode and the general hash join when a working-memory budget is
active. Budgeted execution reports `peakWorkingMemoryBytes`; unbudgeted runs
report process RSS. The logical operator tree and mode identify the query and
memory-budget behavior associated with each measurement.

Each query sample is paired with a separate scan-control process that reads
the same generated columns and provides a scan and runtime baseline.
The report includes raw high-water RSS growth and
`medianQueryGrowthAboveControlBytes`, which compares query growth with control
growth for each pair. These measurements show operator, scan, and runtime
memory trends together. RSS includes Node.js and allocator memory, and the
high-water measurement can include setup allocations. Read paired RSS values
alongside heap usage and `peakWorkingMemoryBytes`, then compare how each
measure grows with input size. The report is a diagnostic for comparing these
distinct memory measures across representative workloads. Each sample also
records the operator tree and details so the report shows which execution path
produced the measurement. The
`medianAdjustedRssGrowthToEstimateRatio` compares adjusted RSS growth with the
tracked estimate for budgeted runs. Use it to find paths that merit closer
review while reading the raw measurements and control values alongside it.

## Iceberg merge

Build the package and make `iceberg-typescript` 0.9.1 or later available to run
a full table merge. For example,

```sh
npm run build
node benchmarks/memory-calibration/merge.mjs --rows 1600000 --budget-mib 256
```

The benchmark writes a temporary table, merges a streamed source, and checks
every resulting row. It reports elapsed time and peak process RSS alongside
the configured working-memory budget.
