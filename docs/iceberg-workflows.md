# Iceberg workflows

Follow these examples to read and write Iceberg tables with SQL. A SQL
session runs your queries. A table provider connects the session to the
data. The tests create temporary tables and check SQL results against
snapshots, Parquet files, and Iceberg metadata.

On this page

- [Run the workflows](#run-the-workflows)
- [Start with a table](#start-with-an-iceberg-table)
- [Run analytics](#analytics)
- [Track snapshots and changes](#snapshots-schema-and-data-changes)
- [Serve and publish data](#serving-and-publishing)
- [Catalog SQL and windows](#catalog-sql-table-operations-and-window-queries)
- [Check writes and data types](#write-correctness-and-type-round-trips)

## Run the workflows

From a source checkout, use Node.js 22.15.0 or later and install the verified
`iceberg-typescript` 0.1.0-rc.1 tarball in a separate directory for the suite.

```sh
npm ci
npm install --prefix .benchmark/iceberg-deps \
  /path/to/iceberg-typescript-0.1.0-rc.1.tgz
iceberg_table_module=$(
  cd .benchmark/iceberg-deps &&
    node -p "require.resolve('iceberg-typescript/table')"
)
export ICEBERG_TABLE_MODULE="$iceberg_table_module"
npm run workflows
```

To iterate against a checkout, point the runner to its compiled table entry
point.

```sh
npm ci
iceberg_checkout=/path/to/iceberg-typescript
export ICEBERG_TABLE_MODULE="$iceberg_checkout/dist/entrypoints/table.js"
npm run workflows
```

Run one workflow by ID with the Node.js test-name filter.

```sh
node --experimental-strip-types --test --test-name-pattern='^29 ' \
  test/workflows/suite.test.ts
```

## Start with an Iceberg table

```ts
import { LocalTable } from "iceberg-typescript/table";
import {
  SqlSession,
  date,
  icebergSource,
  writableIcebergSource,
} from "iceberg-sql";

const orders = await LocalTable.open("/warehouse/orders");
const monthly = await LocalTable.open("/warehouse/monthly_revenue");
const session = new SqlSession()
  .register("orders", icebergSource(orders))
  .register("monthly_revenue", writableIcebergSource(monthly));

const result = await session.execute(
  `
  INSERT INTO monthly_revenue (region, sales, gross)
  SELECT region, COUNT(*), SUM(amount)
  FROM orders
  WHERE day >= $1 AND day < $2 AND status = 'paid'
  GROUP BY region
`,
  { parameters: [date("2026-01-01"), date("2026-02-01")] },
);

if (result.kind === "write") {
  console.log(result.rowsAffected, result.metadataLocation);
}
```

The target schema in this example contains `region` as a string, `sales` as a
long, and `gross` as a decimal. Use the `fields` option to project a wider
Iceberg schema at registration.
See [Iceberg column types](api.md#iceberg-column-types) for the SQL mappings.
Inserts validate target columns and exact decimal precision as rows stream
into the Iceberg writer. Use an explicit `CAST` when rounding is part of the
intended calculation.

## Analytics

- **01 Regional dashboard**
  Bind region, date, and status parameters against an Iceberg snapshot.
- **02 Daily revenue report**
  Group by date and compare exact decimal totals and 64-bit counts.
- **03 Product leaderboard**
  Rank paid gross sales and limit the result to the top two products.
- **04 Net revenue**
  Treat optional discounts as zero when calculating net amounts.
- **05 Refund reconciliation**
  Compute two separately filtered aggregates in a single query.
- **06 Subscription tier reporting**
  Join paid orders with the Iceberg customer table and group by tier.
- **07 Customers awaiting a first purchase**
  Use correlated `NOT EXISTS` to identify customers without an order.
- **08 Product catalog reconciliation**
  Flag order lines whose SKU is missing from the product table.
- **09 Zero-sales products**
  Retain unmatched products when filtering the order side of a left join.
- **10 Order value cohorts**
  Assign and group high- and standard-value sales bands.
- **11 Active buyers**
  Count distinct customers while excluding guest checkouts.
- **12 Regional threshold report**
  Bind named CTE columns and filter grouped totals with `HAVING`.
- **13 Reporting window**
  Use date literals, inclusive bounds, and year extraction.
- **14 Customer search**
  Match a Unicode name with case-insensitive SQL search.
- **15 Support review queue**
  Produce a stable page using a deterministic sort, limit, and offset.

Source checkout examples are in `test/workflows/analytics.ts`.

## Snapshots, schema, and data changes

- **16 Incremental ingestion reconciliation**
  Join two pinned snapshots to find newly ingested orders.
- **17 Period close**
  Reproduce an earlier report through a named Iceberg tag.
- **18 Incident reconstruction**
  Resolve the table state as of a recorded commit time.
- **19 Commit lineage audit**
  Expose Iceberg snapshot metadata to SQL and verify parent links and
  operations.
- **20 Column rename**
  Read historical Parquet files through the renamed Iceberg field ID.
- **21 Optional field rollout**
  Read old and new Parquet files together after adding a nullable field.
- **22 Physical duplicate correction**
  Verify an Iceberg v2 position delete against current and prior snapshots.
- **23 Business key cleanup**
  Apply a v2 equality delete and verify a later append for the same key remains
  visible.
- **24 Event suppression**
  Apply an Iceberg v3 Puffin deletion vector and verify its metadata.
- **25 Regional inventory refresh**
  Replace one partition in a single snapshot while retaining other partitions
  and the prior snapshot.

Source checkout examples are in `test/workflows/snapshots.ts`. See
[Iceberg scan planning and delete semantics][scan-planning].

[scan-planning]: https://iceberg.apache.org/spec/#scan-planning

## Serving and publishing

- **26 Stream a support lookup**
  Request only needed columns and close the Iceberg scan when the consumer stops
  or cancels.
- **27 Read from an authenticated catalog**
  Discover a table through the Iceberg REST client and run a SQL aggregation.
- **28 Append billing entries**
  Preserve exact 64-bit IDs, validate decimals, and round only where the SQL
  requests it.
- **29 Publish a revenue rollup**
  Stream `INSERT … SELECT` into a new snapshot and preserve the snapshot for an
  empty append.
- **30 Recover from a failed append**
  Verify that a later invalid row leaves the prior snapshot intact and that
  concurrent appends commit consistently.

Source checkout examples are in `test/workflows/delivery.ts`.

## Catalog SQL, table operations, and window queries

- **31 Create and maintain a catalog table**
  Discover a SQLite-backed Iceberg namespace and table, write with `UPDATE`,
  `DELETE`, and `MERGE`, and query the original snapshot.
- **32 Analyze timestamped events**
  Preserve microseconds across a write and read, then compare ranks, peer-aware
  totals, rolling frames, and `LAG` with `IGNORE NULLS`.
- **33 Read changes between snapshots**
  Scan appended rows and logical changes across append, delete, and compaction
  commits.
- **34 Refresh individual partitions**
  Replace the partitions represented by a query and read the previous snapshot.
- **35 Publish a new table from a query**
  Publish rows and table metadata together and validate input before
  publication.
- **36 Evolve a table in SQL**
  Add and rename columns, evolve partition transforms, and read the historical
  schema.
- **37 Manage snapshot references**
  Create a tag and branch, roll back the current snapshot, and fast-forward to
  the branch head.
- **38 Maintain an Iceberg table**
  Compact data, rewrite manifests, and expire old snapshots.
- **39 Work with nested data**
  Write structs, arrays, and maps, expand nested values with `UNNEST`, and copy
  the schema with CTAS.
- **40 Profile an Iceberg query**
  Report operator timings, output rows, storage bytes, and file pruning.
- **41 Publish through a REST catalog**
  Stage a new table, publish its rows with an Iceberg commit, and verify failure
  isolation.
- **42 Prune files for joins**
  Push eligible predicates into both Iceberg scans while preserving unmatched
  outer rows.
- **43 Shift event dates and times**
  Prune an Iceberg partition with an interval date filter and write nanosecond
  timestamp results to a v3 table.
- **44 Publish analytical aggregates**
  Store exact decimal collections, filtered counts, and pairwise correlation in
  a catalog table.
- **45 Report subtotals and grand totals**
  Produce multiple grouping levels in one scan and identify subtotal nulls with
  `GROUPING_ID`.
- **46 Traverse Iceberg edges**
  Use a recursive CTE to follow active edges with partition pruning, then
  publish reachable nodes and shortest distances with CTAS.

Source checkout examples are in `test/workflows/sql-features.ts`.

## Write correctness and type round trips

- **47 Match MERGE keys exactly**
  Match exact numeric keys and verify the committed snapshot after validation.
- **48 Resolve dotted table names**
  Join and copy between a quoted table name containing a dot and a table in a
  qualified namespace.
- **49 Apply write defaults**
  Preserve top-level and nested defaults, explicit nulls, and stored
  mixed-case column names.
- **50 Validate converted map keys**
  Check key uniqueness in the target Iceberg type before publication.
- **51 Copy typed values**
  Round-trip binary, fixed, UUID, time, and variant values through
  `INSERT … SELECT` and CTAS.
- **52 Retry writes across schema changes**
  Check stale queued writes and retry them against the updated schema.
- **53 Promote array elements in a union**
  Materialize the union in both input orders and verify exact decimals.
- **54 Publish conditional timestamps and float unions**
  Preserve nanosecond and single-precision types when materializing queries.
- **55 Resolve mixed-case partition columns**
  Create, add, and drop partition fields using case-insensitive SQL names.
- **52 Rebind writes after schema changes**
  Run a schema change alongside queued writes, then resubmit them against
  the new schema and verify the published rows.

Source checkout examples are in `test/workflows/write-correctness.ts`.
