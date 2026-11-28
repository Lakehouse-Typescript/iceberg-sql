# 30 Iceberg workflows

The suite creates Iceberg tables in a temporary directory and checks SQL results against committed snapshots, Parquet files, and Iceberg metadata. The examples use the same public SQL session and provider APIs as an application.

## Run the workflows

Use Node.js 24 or later and a built `iceberg-typescript` checkout or installed package. When using a checkout, point the runner to its compiled table entry point.

```sh
npm ci
export ICEBERG_TABLE_MODULE=/path/to/iceberg-typescript/dist/entrypoints/table.js
npm run workflows
```

Run one workflow by ID with the Node.js test-name filter.

```sh
node --test --test-name-pattern='^29 ' test/workflows/suite.test.ts
```

## Start with an Iceberg table

```ts
import { LocalTable } from 'iceberg-typescript/table';
import { SqlSession, date, icebergSource, writableIcebergSource } from 'iceberg-sql';

const orders = await LocalTable.open('/warehouse/orders');
const monthly = await LocalTable.open('/warehouse/monthly_revenue');
const session = new SqlSession()
  .register('orders', icebergSource(orders, orders.schema.fields))
  .register('monthly_revenue', writableIcebergSource(monthly, monthly.schema.fields));

const result = await session.execute(`
  INSERT INTO monthly_revenue (region, sales, gross)
  SELECT region, COUNT(*), SUM(amount)
  FROM orders
  WHERE day >= $1 AND day < $2 AND status = 'paid'
  GROUP BY region
`, { parameters: [date('2026-01-01'), date('2026-02-01')] });

console.log(result.rowsWritten, result.metadataLocation);
```

The target schema in this example contains `region` as a string, `sales` as a long, and `gross` as a decimal. The SQL provider accepts Iceberg booleans, strings, dates, integers, floats, doubles, and decimals. When reading a wider Iceberg schema, pass the fields the SQL session needs. Inserts validate the target columns and exact decimal precision as rows stream into the Iceberg writer. Use an explicit `CAST` when rounding is part of the intended calculation.

## Analytics

| ID | Workflow | What it checks |
|---:|---|---|
| 01 | Regional dashboard | Bind region, date, and status parameters against an Iceberg snapshot. |
| 02 | Daily revenue report | Group by date and compare exact decimal totals and 64-bit counts. |
| 03 | Product leaderboard | Rank paid gross sales and limit the result to the top two products. |
| 04 | Net revenue | Treat optional discounts as zero when calculating net amounts. |
| 05 | Refund reconciliation | Compute two separately filtered aggregates in a single query. |
| 06 | Subscription tier reporting | Join paid orders with the Iceberg customer table and group by tier. |
| 07 | Customers awaiting a first purchase | Use correlated `NOT EXISTS` to identify customers without an order. |
| 08 | Product catalog reconciliation | Flag order lines whose SKU is missing from the product table. |
| 09 | Zero-sales products | Retain unmatched products when filtering the order side of a left join. |
| 10 | Order value cohorts | Assign and group high- and standard-value sales bands. |
| 11 | Active buyers | Count distinct customers while excluding guest checkouts. |
| 12 | Regional threshold report | Bind named CTE columns and filter grouped totals with `HAVING`. |
| 13 | Reporting window | Use date literals, inclusive bounds, and year extraction. |
| 14 | Customer search | Match a Unicode name with case-insensitive SQL search. |
| 15 | Support review queue | Produce a stable page using a deterministic sort, limit, and offset. |

[Runnable analytics cases](../test/workflows/analytics.ts)

## Snapshots, schema, and data changes

| ID | Workflow | What it checks |
|---:|---|---|
| 16 | Incremental ingestion reconciliation | Join two pinned snapshots to find newly ingested orders. |
| 17 | Period close | Reproduce an earlier report through a named Iceberg tag. |
| 18 | Incident reconstruction | Resolve the table state as of a recorded commit time. |
| 19 | Commit lineage audit | Expose Iceberg snapshot metadata to SQL and verify parent links and operations. |
| 20 | Column rename | Read historical Parquet files through the renamed Iceberg field ID. |
| 21 | Optional field rollout | Read old and new Parquet files together after adding a nullable field. |
| 22 | Physical duplicate correction | Verify an Iceberg v2 position delete against current and prior snapshots. |
| 23 | Business key cleanup | Apply a v2 equality delete and verify a later append for the same key remains visible. |
| 24 | Event suppression | Apply an Iceberg v3 Puffin deletion vector and verify its metadata. |
| 25 | Regional inventory refresh | Replace one partition in a single snapshot while retaining other partitions and the prior snapshot. |

[Runnable snapshot cases](../test/workflows/snapshots.ts) · [Iceberg scan planning and delete semantics](https://iceberg.apache.org/spec/#scan-planning)

## Serving and publishing

| ID | Workflow | What it checks |
|---:|---|---|
| 26 | Stream a support lookup | Request only needed columns and close the Iceberg scan when the consumer stops or cancels. |
| 27 | Read from an authenticated catalog | Discover a table through the Iceberg REST client and run a SQL aggregation. |
| 28 | Append billing entries | Preserve exact 64-bit IDs, validate decimals, and round only where the SQL requests it. |
| 29 | Publish a revenue rollup | Stream `INSERT … SELECT` into a new snapshot and preserve the snapshot for an empty append. |
| 30 | Recover from a failed append | Verify that a later invalid row leaves the prior snapshot intact and that concurrent appends commit consistently. |

[Runnable serving and publishing cases](../test/workflows/delivery.ts)
