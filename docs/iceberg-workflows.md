# Iceberg workflows

[Project overview](../README.md) · [Quick start](../README.md#quickstart) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

Use these examples to read and write Iceberg tables with SQL. A SQL session
runs each query. A table provider gives SQL access to a table's rows. A
snapshot is a saved table version. The examples create temporary tables and
check results against saved versions, Parquet files, and table metadata.

On this page

- [Run the workflows](#run-the-workflows)
- [Start with a table](#start-with-an-iceberg-table)
- [Run analytics](#analytics)
- [Track snapshots and changes](#snapshots-schema-and-data-changes)
- [Serve and publish data](#serving-and-publishing)
- [Catalog SQL and windows](#catalog-sql-table-operations-and-window-queries)
- [Check writes and data types](#write-correctness-and-type-round-trips)

## Run the workflows

Use Node.js 22.15 or later. From a local copy of this repository, install
`iceberg-typescript` in a separate folder before running the examples.

```sh
npm ci
npm install --prefix .benchmark/iceberg-deps iceberg-typescript
iceberg_table_module=$(
  cd .benchmark/iceberg-deps &&
    node -p "require.resolve('iceberg-typescript/table')"
)
iceberg_runtime_module=$(
  cd .benchmark/iceberg-deps &&
    node -p "require.resolve('iceberg-typescript')"
)
export ICEBERG_TABLE_MODULE="$iceberg_table_module"
export ICEBERG_TYPESCRIPT_MODULE="$iceberg_runtime_module"
npm run workflows
```

To use a local checkout, point the runner to its compiled table entry point.

```sh
npm ci
iceberg_checkout=/path/to/iceberg-typescript
export ICEBERG_TABLE_MODULE="$iceberg_checkout/dist/entrypoints/table.js"
export ICEBERG_TYPESCRIPT_MODULE="$iceberg_checkout/dist/index.js"
npm run workflows
```

Run one workflow by its number with the Node.js test-name filter.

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

if (result.kind === "write" && result.operation === "append") {
  console.log(result.rowsWritten, result.metadataLocation);
}
```

The target table has a string column named `region`, a long column named
`sales`, and a decimal column named `gross`. Use the `fields` option to select
more columns when you register the table. See the
[Iceberg column types](api.md#iceberg-column-types) guide for the SQL type of
each Iceberg type.

During an insert, the writer checks the target columns and rounds each decimal
to the scale in the Iceberg schema. Add an explicit `CAST` when the query
should round the value before the write.

## Analytics

- **01 Regional sales dashboard**
  Filter an Iceberg snapshot by region, date, and status.
- **02 Daily revenue report**
  Group by date and check exact decimal totals and large row counts.
- **03 Top products by sales**
  Rank sales from paid orders by product and return the top two.
- **04 Net revenue**
  Treat a missing discount as zero when calculating net amounts.
- **05 Compare refund totals**
  Calculate two totals with different filters in one query.
- **06 Sales by subscription tier**
  Join paid orders to customer data and group by subscription tier.
- **07 Customers awaiting their first order**
  Use `NOT EXISTS` to find customers with an empty order history.
- **08 Match product codes to the catalog**
  Find order lines that need a matching product code (`SKU`) in the catalog.
- **09 Products awaiting their first sale**
  Keep unmatched products in the results as you filter orders.
- **10 Group orders by value**
  Classify orders as high-value or standard-value and group the results.
- **11 Count active buyers**
  Count unique customers and exclude guest checkouts.
- **12 Compare regions with a target**
  Name columns in a common table expression (CTE) and filter totals with
  `HAVING`.
- **13 Report by year**
  Use date values and inclusive date bounds, then group the results by year.
- **14 Search customer names**
  Use a case-insensitive search for a Unicode name.
- **15 Page through support cases**
  Sort cases in a stable order, then choose a page with `LIMIT` and `OFFSET`.

Source checkout examples are in `test/workflows/analytics.ts`.

## Snapshots, schema, and data changes

- **16 Find newly loaded orders**
  Compare two selected snapshots and find the orders added between them.
- **17 Recreate a period-close report**
  Use an Iceberg tag to run a report against an earlier table state.
- **18 Read the table at a recorded time**
  Select the table state that was current at a recorded commit time.
- **19 Check snapshot history**
  Read snapshot metadata and check parent snapshots and commit operations.
- **20 Rename a column**
  Read older Parquet files after renaming a column. Iceberg keeps the same
  field ID for that column.
- **21 Add an optional column**
  Read old and new Parquet files after adding a column that can be null.
- **22 Remove a duplicate row**
  Use an Iceberg v2 position delete and compare the current and earlier
  snapshots.
- **23 Delete rows by business key**
  Use a v2 equality delete, then check that a later row with the same key stays
  visible.
- **24 Hide selected events**
  Use an Iceberg v3 Puffin deletion vector and check its metadata.
- **25 Refresh one region's inventory**
  Replace one partition in a single snapshot. Keep the other partitions and
  the earlier snapshot.

Source checkout examples are in `test/workflows/snapshots.ts`. See
[Iceberg scan planning and delete semantics][scan-planning].

[scan-planning]: https://iceberg.apache.org/spec/#scan-planning

## Serving and publishing

- **26 Stream a support lookup**
  Read only the needed columns. Close the Iceberg scan when the reader stops or
  cancels.
- **27 Read from an authenticated catalog**
  Sign in to the Iceberg REST catalog, find a table, and calculate a SQL
  aggregate.
- **28 Add billing entries**
  Keep 64-bit IDs exact and write decimals at the scale set by the table schema.
- **29 Save a revenue summary**
  Stream `INSERT … SELECT` into a new snapshot. The current snapshot stays in
  place when the query returns zero rows.
- **30 Keep earlier data after an append error**
  Check that an append validation error leaves the previous snapshot intact.
  Also check that concurrent appends commit consistently.

Source checkout examples are in `test/workflows/delivery.ts`.

## Catalog SQL, table operations, and window queries

- **31 Create and update a catalog table**
  Find a table in a SQLite-backed catalog. Change rows with `UPDATE`, `DELETE`,
  and `MERGE`, then read the earlier snapshot.
- **32 Analyze events with timestamps**
  Keep microseconds when writing and reading timestamps. Compare rankings,
  totals for tied rows, rolling totals, and `LAG` with `IGNORE NULLS`.
- **33 Read changes between snapshots**
  Read added rows and other changes across append, delete, and compaction
  commits.
- **34 Replace selected partitions**
  Replace the partitions returned by a query, then read the earlier snapshot.
- **35 Create a table from a query**
  Use `CREATE TABLE AS SELECT` (CTAS) to save the rows and table metadata
  together. Check the input before saving.
- **36 Change a table schema in SQL**
  Add or rename columns, change partition transforms, and read the older schema.
- **37 Create and move snapshot references**
  Create a tag and branch, roll back to an earlier snapshot, and move a branch
  to another branch's latest snapshot.
- **38 Maintain an Iceberg table**
  Combine data files, rewrite manifests, and remove old snapshots.
- **39 Read and write nested data**
  Write structs, arrays, and maps. Expand nested values with `UNNEST` and copy
  the schema with CTAS.
- **40 Measure an Iceberg query**
  Report operator times, output rows, bytes read, and files skipped.
- **41 Create a table through a REST catalog**
  Stage a table, save its rows in an Iceberg commit, and check how errors are
  handled.
- **42 Skip files when joining tables**
  Send eligible filters to both Iceberg scans and keep unmatched rows from an
  outer join.
- **43 Shift event dates and times**
  Use an interval date filter to skip partitions and write nanosecond
  timestamps to a v3 table.
- **44 Save analytical totals**
  Store exact decimal collections, filtered counts, and pairwise correlation
  in a catalog table.
- **45 Calculate subtotals and a grand total**
  Return multiple grouping levels in one scan. Use `GROUPING_ID` to find
  subtotal rows.
- **46 Follow links between Iceberg rows**
  Use a recursive CTE to follow active links while skipping partitions. Create
  a table of reachable nodes and their shortest distances with CTAS.

Source checkout examples are in `test/workflows/sql-features.ts`.

## Write correctness and type round trips

- **47 Match `MERGE` keys exactly**
  Preserve the exact values of numeric keys, then check the saved snapshot.
- **48 Use table names with dots**
  Join and copy data from a quoted table name with a dot and a table in a
  named namespace.
- **49 Use defaults when writing rows**
  Check top-level and nested defaults, explicit null values, and mixed-case
  column names.
- **50 Check converted map keys**
  Check that map keys stay unique after conversion to the Iceberg type.
- **51 Copy values with special types**
  Copy binary, fixed, UUID, time, and variant values with `INSERT … SELECT`
  and CTAS.
- **52 Retry a write after a schema change**
  Resubmit a queued write after a schema change so it uses the latest schema.
- **53 Combine arrays with `UNION`**
  Check array type promotion and exact decimal values in both input orders.
- **54 Keep timestamp and float types when saving results**
  Preserve nanosecond timestamps and single-precision floats in conditional
  expressions, unions, and tables created from queries.
- **55 Use mixed-case partition columns**
  Create, add, and drop partition fields with case-insensitive SQL names.
- **56 Keep decimal types with `LEAST` and `GREATEST`**
  Create a table from these functions and check that decimal values and types
  stay exact.
- **57 Keep query results consistent when skipping files**
  Check that skipping files for a filter keeps SQL results and errors the same.
- **58 Keep string range filters in SQL order**
  Check that Iceberg uses the same string order as SQL for a range filter.
- **59 Write unmatched rows with null `MERGE` keys**
  Write unmatched source and target rows with null keys in one snapshot.
- **60 Create and update v4 tables**
  Write `FILE` values, update column files, save a merge-on-read deletion
  vector, and upgrade a v3 table to v4.
- **61 Add and check v4 constraints**
  Use `CHECK` and `UNIQUE` rules, create a primary key, then add, validate, and
  remove a constraint in SQL.
- **62 Use v3 and v4 write defaults**
  Use literal defaults, add `CURRENT_TIMESTAMP`, and change a default in SQL.
- **63 Forward REST v4 constraint updates**
  Verify constraint updates and metadata location guards through SQL.
- **64 Match signed floating-point zeros in `MERGE`**
  Match positive and negative zeros in float and double keys, including
  composite keys.

Source checkout examples are in `test/workflows/write-correctness.ts` and
`test/workflows/catalog-rest-v4.ts`.
