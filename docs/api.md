# API

Use the [quickstart](../README.md#quickstart) to run your first query.

On this page

- [Run a query](#run-and-inspect-queries)
- [Register a table provider](#register-a-custom-table-provider)
- [Set session limits](#set-session-limits)
- [Handle errors](#handle-errors)
- [Restrict a session](#expose-a-restricted-sql-session)
- [Work with Iceberg](#work-with-iceberg)

## Run and inspect queries

Use these methods with registered tables or attached catalogs.

| To | Call |
| --- | --- |
| Get all rows and the output columns | `await session.query(sql, options)` |
| Stream rows and read output columns | `await session.stream(sql, options)` |
| Inspect the physical plan | `await session.explain(sql, options)` |

Each row is an array. The values appear in the order of the output columns.
`COUNT(*)` returns a JavaScript `bigint`.

Give the query a `parameters` array. The first value fills `$1`, the second
fills `$2`, and so on. Use
`decimal('19.95')`, `date('2026-01-01')`,
`timestamp('2026-01-01T00:00:00.123456789Z')`, and
`interval('7', 'interval day')` for typed values.

Pass an `AbortSignal` to cancel catalog reads, scans, or work before
publication. Once a write begins publishing, the session waits for the
adapter’s commit outcome, including an unknown commit state when the adapter
reports one.

## Register a custom table provider

Implement `TableProvider` to query data from your own source.

1. Put the column names and types in `columns`.
2. Add a `scan(request)` method. For each batch, yield a `rowCount` and one
   vector for each column in `request.columns`, in the same order. Use
   `columnVector(values)` to turn an array of values into a vector.
3. Include the row count even when the request asks for zero columns. Check
   `request.signal` during the scan so it can stop when canceled.
4. Call `session.register(name, provider)` to give the table a SQL name.

If you provide `countRows(request)`, return an exact count of visible rows
matching the requested predicate. This method is optional. The session can
count rows from scan batches.

## Set session limits

Pass `limits` when you create a session. Limits are inclusive and accept
nonnegative safe integers.

```ts
const session = new SqlSession({
  limits: {
    maxRecursionLevel: 50,
    maxRecursionRows: 100_000,
    maxResultRows: 10_000,
    maxWorkingMemoryBytes: 64 * 1024 * 1024,
  },
});
```

`maxResultRows` caps the rows collected by `query()`. Restricted sessions
also apply this limit to streams and analyzed queries. Use `stream()` to
consume results incrementally or SQL `LIMIT` to choose the result size.
Full-access sessions collect the full result by default.
The recursion limits apply per recursive CTE, including the anchor. See
[recursive CTE compatibility](compatibility.md#sql-behavior).

`maxSqlLength` limits statement length in UTF-16 code units. `maxSqlTokens`
counts SQL tokens after comments and whitespace are skipped.

`maxScannedRows` counts rows delivered by table providers across the entire
statement, including repeated scans and the full size of each received batch.
With this limit set, scans use batches so the session can account for rows
before operators consume them. This includes queries such as `COUNT(*)`.

`maxWorkingMemoryBytes` sets an optional estimate-based budget per statement.
Joins, sorts, windows, aggregate groups and their retained values, distinct
and set-operation keys, subquery lookup state, recursive CTE rounds, reused
CTE rows, and results collected by `query()` share this budget. It applies to
`stream()`,
`explainAnalyze()`, and the tracked read operators in SQL writes. A statement
that needs more working memory raises `SqlLimitError` with the responsible
`operator`. Use `EXPLAIN ANALYZE` to see `peak_working_memory_bytes` on the root
operator when this limit is set.

With a budget set, aggregates use local row execution and operators iterate
locally for paths that would collect worker results. Hash-based set operations
track distinct keys and multiplicities. `UNION ALL` streams both inputs.
Recursive CTEs share the budget across the previous and current rounds.
Source I/O, caches, expression temporaries, and state outside the tracked
operators have their own allocations. Concurrent statements each get a
budget. Use `stream()` to consume output without retaining it in the session.

## Handle errors

Use `getSqlErrorCode(error)` to handle SQL failures by their stable category.
For example, `TABLE_NOT_FOUND`, `MISSING_PARAMETER`, and `DIVISION_BY_ZERO`
identify lookup, binding, and evaluation failures. `SqlSyntaxError` includes
the start (`offset`, `line`, `column`) and exclusive end (`endOffset`,
`endLine`, `endColumn`) of the SQL error. Use `sql.slice(offset, endOffset)`
to highlight the original text. Offsets start at zero and count UTF-16 code
units. Lines and columns start at one. Errors at the end of the statement
use an empty range. `SqlLimitError` has code `LIMIT_EXCEEDED` and provides
`limitName`, `limit`, and `actual`. Streaming evaluation errors surface while
you iterate the rows.

Catalog and storage errors keep their original provider fields and causes.
Use `getIcebergErrorCode(error)` from `iceberg-typescript` for Iceberg
failures. Cancellation propagates the signal’s original reason.

## Expose a restricted SQL session

Set `access: 'restricted'` to let callers read the tables your app registers.
Create a separate session for each set of access permissions. In each session,
register providers that return only the rows and columns those callers may
read.

```ts
const reports = new SqlSession({
  access: 'restricted',
  limits: {
    maxResultRows: 1_000,
    maxScannedRows: 50_000,
  },
}).register('orders', authorizedOrders);

await reports.query('SELECT id FROM orders WHERE region = $1', {
  parameters: ['eu'],
  signal: AbortSignal.timeout(5_000),
});
```

Restricted sessions support queries, streams, and explain plans over the
registered view. They return `ACCESS_DENIED` for unregistered tables, writes,
catalog attachment and discovery, automatic Iceberg metadata tables, and SQL
snapshot or change selection. The application can register a specific snapshot
or metadata view when that data belongs in the authorized scope.

Restricted sessions set these defaults per statement. Pass `limits` to tune
them for the data and queries your application serves.

| Limit | Default |
| --- | ---: |
| `maxSqlLength` | 16,384 UTF-16 code units |
| `maxSqlTokens` | 1,024 tokens |
| `maxScannedRows` | 1,000,000 provider-delivered rows |
| `maxResultRows` | 10,000 output rows |
| `maxWorkingMemoryBytes` | 64 MiB of estimated working memory |
| `maxRecursionLevel` | 100 levels per recursive binding |
| `maxRecursionRows` | 1,000,000 rows per recursive binding |

Use restricted mode with trusted providers and credentials scoped to the
authorized data. Pass an abort signal to set a cooperative deadline. When
callers require a process boundary, run the session in an OS-isolated process
with its own credentials and CPU and physical memory limits.

## Work with Iceberg

Register an open table with
`session.register('orders', icebergSource(table))`. The provider uses the
table schema and storage adapter. Pass `{ fields }` to select specific Iceberg
fields or supply the schema for a custom scan provider. Use `explain()` to
see which filters can help Iceberg skip files. A `COUNT(*)` query on one table
can use Iceberg's count API, which accounts for deleted rows.

Use `VERSION AS OF` to choose a snapshot by ID, branch, or tag. Use
`TIMESTAMP AS OF` to read the table at a specific time. A string that
contains a signed 64-bit integer selects a snapshot by ID. Use a prefix such
as `release-` in branch and tag names so SQL reads them as names.

Query `orders.snapshots` to see the table's history. Query `orders.files` to
inspect its files.

```sql
SELECT snapshot_id, committed_at, operation FROM orders.snapshots;
SELECT * FROM orders VERSION AS OF 'period_close';
SELECT * FROM orders TIMESTAMP AS OF '2026-01-31T23:59:59Z';
```

Attach a connected catalog for discovery and table creation. Use
`icebergLocalCatalog()` for SQLite and PostgreSQL or `icebergRestCatalog()`
for REST. `query()`, `stream()`, and `explain()` resolve catalog tables on
demand.

```ts
import { SqlSession, icebergRestCatalog } from "iceberg-sql";

const db = new SqlSession().attachCatalog(
  "lake",
  icebergRestCatalog(catalog),
  ["reporting"],
);
await db.query("SHOW TABLES IN lake.reporting");
await db.execute(`CREATE TABLE lake.reporting.events (
  id BIGINT NOT NULL, event_time TIMESTAMP WITH TIME ZONE, region STRING
) USING ICEBERG PARTITIONED BY (region)`);
```

Use `writableIcebergSource(table)` for an open writable table, or write
through an attached catalog. `execute()` supports `INSERT`, `DELETE`,
`UPDATE`, and `MERGE INTO`. `DELETE` and `UPDATE` accept predicates that
translate exactly to Iceberg filters, including null-safe comparisons between
a column and a compatible literal or parameter. Use equality keys in
`MERGE ON` and put action conditions in `WHEN` clauses. Each merge source key
must be unique and non-null.

When a queued write was bound against an earlier schema, the session reports
`INVALID_OPERATION`. Submit the statement again to bind against the current
schema, after checking that its target columns still match the intended write.

Narrow `ExecuteResult` by its `kind`. A `write` result includes `rowsAffected`
for an append or when the provider reports an exact count. A partition
overwrite reports `rowsWritten`. A `ddl` result reports its command and
whether it was applied or skipped. Applied `CREATE TABLE AS SELECT` results
also include `rowsWritten`. A `maintenance` result reports a completed
procedure call. The result includes `metadataLocation` when the provider
supplies it.

Timestamp values preserve microsecond and nanosecond precision. Use timestamp
literals, casts, and `EXTRACT` in SQL, and use `timestamp()` and
`formatTimestamp()` in TypeScript. Window functions support partitioning,
ordering, named windows, `ROWS` and `RANGE` frames, ranking, lead and lag, and
aggregate windows.

### Read changes and publish results

```sql
SELECT id, _change_type, _commit_snapshot_id
FROM TABLE_CHANGES(lake.reporting.orders, $1, $2)
ORDER BY _change_ordinal;

CREATE TABLE lake.reporting.daily_sales USING ICEBERG PARTITIONED BY (day)
AS SELECT day, SUM(amount) AS gross FROM lake.reporting.orders GROUP BY day;

INSERT OVERWRITE TABLE lake.reporting.daily_sales PARTITIONS
SELECT day, SUM(amount) AS gross
FROM lake.reporting.orders WHERE day = $1 GROUP BY day;
```

`TABLE_CHANGES` reads changes from an exclusive start snapshot through an
inclusive end snapshot. Pass snapshot IDs or tag names. The optional fourth
argument `TRUE` pairs before and after images using the table's identifier
fields. `TABLE_APPENDS` reads rows from append commits over the same range.
Both functions work in joins and common table expressions.

`CREATE TABLE AS SELECT` publishes the table and its rows together through a
catalog with staged creation. Add a column definition or a cast to specify the
result type. `INSERT OVERWRITE … PARTITIONS` refreshes the partitions
represented by the query result in one snapshot. An empty result preserves the
previous snapshot.

### Evolve and maintain a table

```sql
ALTER TABLE orders ADD COLUMN source STRING;
ALTER TABLE orders RENAME COLUMN source TO sales_channel;
ALTER TABLE orders SET IDENTIFIER FIELDS id;
ALTER TABLE orders ADD PARTITION FIELD days(event_time) AS event_day;
ALTER TABLE orders CREATE TAG period_close AS OF VERSION $1;
ALTER TABLE orders CREATE BRANCH candidate;

CALL lake.system.fast_forward(
  table => 'reporting.orders', branch => 'main', to => 'candidate');
CALL lake.system.rollback_to_snapshot(
  table => 'reporting.orders', snapshot_id => $1);
CALL lake.system.rewrite_data_files(
  table => 'reporting.orders', rewrite_all => TRUE);
CALL lake.system.rewrite_manifests(table => 'reporting.orders');
CALL lake.system.expire_snapshots(
  table => 'reporting.orders', older_than => $1, retain_last => 5);
```

Schema edits preserve Iceberg field IDs across renames. Use `DROP COLUMN`,
`DROP PARTITION FIELD`, or `REPLACE PARTITION FIELD ... WITH ...` to evolve an
existing table. Snapshot expiration updates the retained snapshot history.

### Iceberg column types

| Iceberg field | SQL type |
| --- | --- |
| `int`, `long` | `integer`, `bigint` |
| `float`, `double` | `double` |
| `decimal(p,s)` | `decimal` |
| `boolean`, `string`, `date`, `time`, `variant` | Same type |
| `uuid` | `string` |
| `binary`, `fixed[n]` | `binary` |
| `timestamp`, `timestamp_ns` | `timestamp` |
| `timestamptz`, `timestamptz_ns` | `timestamptz` |
| `struct`, `list`, `map` | Same type, using the declared nested schema |

### Query nested columns and inspect execution

Define Iceberg nested columns with `STRUCT<name: STRING>`, `ARRAY<INT>`, and
`MAP<STRING, INT>`. The SQL value types `SqlStruct`, `SqlList`, and `SqlMap`
can be passed as query parameters or returned in result rows. Read struct
fields with dot notation, arrays with zero-based subscripts such as
`items[0]`, and maps by key. An out-of-bounds array index raises
`INVALID_ARRAY_INDEX`. `WITH ORDINALITY` starts counting at `1`.

```sql
SELECT o.customer.name, i.item.sku, i.position
FROM orders AS o
CROSS JOIN UNNEST(o.items) WITH ORDINALITY AS i(item, position);

EXPLAIN ANALYZE SELECT id FROM orders WHERE region = $1 LIMIT 100;
```

`UNNEST` expands lists into rows and maps into key and value columns. Use
`LEFT JOIN UNNEST … ON …` to retain rows with empty or null collections.
Combine compatible query results using `UNION`, `INTERSECT`, or `EXCEPT` with
optional `ALL`.

Use `TRY_CAST(value AS type)` to keep rows with malformed or out-of-range
values. `TRY_CAST(raw_amount AS DECIMAL(12,2))` returns a decimal on success
and `NULL` when the value cannot be converted.

Use `JOIN … USING (key)` to join on shared key names, or `NATURAL JOIN` to
match all shared columns. `SELECT *` lists the shared keys first, and
qualified references such as `orders.id` return the key from that input.

Use `INTERVAL 7 DAYS` or `INTERVAL '1-2' YEAR TO MONTH` in calendar
calculations, timestamp filters, and `RANGE` windows. Use `formatInterval()`
to display returned `SqlInterval` values in SQL notation.

Use `COUNT_IF`, `COUNT(DISTINCT a, b)`, `COLLECT_LIST`, `COLLECT_SET`,
`MIN_BY`, `MAX_BY`, and statistical aggregates such as `STDDEV_SAMP`, `CORR`,
and `REGR_SLOPE` in analytical queries. An `OVER` clause applies an aggregate
to a window frame.

Use `GROUP BY ROLLUP(region, category)` for details, regional subtotals, and a
grand total. `GROUPING(region)` and `GROUPING_ID(region, category)` identify
the level of each row.

Use `WITH RECURSIVE` with `UNION ALL` to traverse hierarchies stored in
Iceberg. Each round reads the rows from the previous round.

```sql
WITH RECURSIVE walk(node, depth) MAX RECURSION LEVEL 25 AS (
  SELECT CAST($1 AS BIGINT), 0
  UNION ALL
  SELECT e.end_node, w.depth + 1
  FROM walk w JOIN edges e ON e.start_node = w.node
)
SELECT node, MIN(depth) AS distance
FROM walk GROUP BY node ORDER BY distance, node;
```

`EXPLAIN ANALYZE` executes the query and reports inclusive elapsed time and
output row counts per operator. The root reports `planning_ms` for parsing,
catalog resolution, and plan construction, `execution_ms` for running the
query to completion, and `first_row_ms` for the time from the start of
execution to the first output row. Empty results have a `NULL` first-row time.

Instrumented Iceberg scans report observed bytes, data files read, file
pruning counts, and `storage_paths_read`, the count of distinct paths with
observed bytes during the scan. This count includes any metadata and delete
files observed by the scan. Cached data can reduce observed reads. Use
`explainAnalyze()` to receive the tree as a TypeScript object with
`planningMs`, `executionMs`, `firstRowMs`, and `storagePathsRead`.

Ordered queries with a finite `LIMIT` or `FETCH` use a `TopN` operator.
Eligible predicates on individual join inputs are pushed into Iceberg scans
for file pruning. The join planner uses row estimates from global aggregates,
set operations, and `LIMIT` and `OFFSET` to identify small subquery inputs.
