# API

[Project overview](../README.md) · [Quick start](../README.md#quickstart) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

Run your first query with the [quickstart](../README.md#quickstart). This
guide shows how to connect tables, set query limits, and handle errors.

On this page

- [Run a query](#run-and-inspect-queries)
- [Register a table provider](#register-a-custom-table-provider)
- [Set session limits](#set-session-limits)
- [Handle errors](#handle-errors)
- [Restrict a session](#expose-a-restricted-sql-session)
- [Work with Iceberg](#work-with-iceberg)

## Run and inspect queries

Use these methods with registered tables or tables found through an attached
catalog.

| To | Call |
| --- | --- |
| Return all rows and column names | `await session.query(sql, options)` |
| Return exactly one value | `await session.scalar(sql, options)` |
| Keep a sample and check for more rows | `await session.preview(sql, { limit: 25 })` |
| Stream rows and get column names | `await session.stream(sql, options)` |
| Stream column batches | `await session.streamBatches(sql, options)` |
| See the plan for running the query | `await session.explain(sql, options)` |

Each row is an array. Its values follow the order of the output columns.
`COUNT(*)` returns a JavaScript `bigint` value.

Use `toIcebergValues()` when a consumer needs Iceberg's native values. It
preserves column order and converts decimals to strings and dates to day
numbers.

```ts
import { toIcebergValues } from 'iceberg-sql';

const { columns, rows } = await session.query('SELECT * FROM orders');
const nativeRows = rows.map((row) => toIcebergValues(row, columns));
```

Nested values use the output's Iceberg type information. Columns with SQL-only
types need an explicit conversion in the query.

`explain()` accepts `ReadOptions`, which contains `parameters` and `signal`.

`query()`, `scalar()`, `stream()` and `explainAnalyze()` accept
`QueryExecutionOptions`. Both `preview()` and `streamBatches()` extend those
options. Each method accepts a per-call `maxResultRows` ceiling.
`execute()` accepts `ExecuteOptions` with the same read fields and an `update`
setting for write behavior.

Use `scalar()` for a count or another single value. Its result is a
`SqlValue`, including SQL `NULL` as JavaScript `null`. It checks for exactly
one column and one row, raising `CARDINALITY_VIOLATION` for any other shape.

```ts
const count = await session.scalar('SELECT COUNT(*) FROM events');
const sample = await session.preview('SELECT id FROM events ORDER BY id', {
  limit: 25,
});
console.log(count, sample.rows, sample.truncated);
```

`preview()` returns a `QueryPreview` with the usual `columns` and `rows`
plus a `truncated` flag. It reads up to one extra output row in the same
execution to distinguish an exact fit from a longer result. A limit of zero
keeps the columns and tells you whether a row exists. Use `ORDER BY` to
choose which rows come first.

The extra row counts toward `maxResultRows`. A hard ceiling of 25 raises a
limit error on row 26, including during a preview. Set `maxCollectedRows`
to 25 to cap the retained array while allowing the extra read. Operators
such as sorting may scan the full input before returning their first row.

Use `streamBatches()` for single-pass column access. It accepts the same
query options plus `batchSize` (up to 4,096 rows per batch by default) and
`copy`. The cursor forwards column views when available and groups row
results into bounded batches for other plans.

```ts
const { batches } = await session.streamBatches('SELECT id FROM events', {
  batchSize: 1024,
});
for await (const { rowCount, vectors } of batches) {
  const ids = vectors[0]!;
  for (let i = 0; i < rowCount; i++) console.log(ids.get(i));
}
```

Read borrowed vectors before advancing the cursor. Set `copy: true` to
retain independent values after the next read. Breaking out of the loop
closes the scan. A result ceiling allows the final partial batch through
and raises `SqlLimitError` on the next read if more rows exist.

Pass a `parameters` array with the query. The first value fills `$1`, the
second fills `$2`, and so on. Use `decimal('19.95')`, `date('2026-01-01')`,
`timestamp('2026-01-01T00:00:00.123456789Z')`, and
`interval('7', 'interval day')` to create values with these SQL types.
Numeric parameters use `INTEGER` for safe JavaScript numbers in the signed
32-bit range, `BIGINT` for wider safe integers and `bigint` values, and
`DOUBLE` for other numbers. Use `decimal()` for exact decimal values, or cast a
parameter when an expression needs a specific SQL type.

Use SQL `LIMIT` and `OFFSET` to select a page. Pass `maxResultRows` to cap one
call and receive `SqlLimitError` if the result grows beyond that ceiling.

```ts
const page = await session.query(
  'SELECT id FROM events ORDER BY id LIMIT $1 OFFSET $2',
  { parameters: [100, 200] },
);
const bounded = await session.query('SELECT id FROM events', {
  maxResultRows: 500,
});
```

Pass an `AbortSignal` to stop catalog reads, table scans, or other work before
a write is published. If publishing has started, the session waits for the
adapter to report the commit result. The adapter may report that the result is
unknown.

## Register a custom table provider

A table provider is the code that lets SQL read a table from a source you
choose. The core `TableProvider` contract requires `columns` and `scan`.

1. Put the column names and types in `columns`.
2. Add a `scan(request)` method. Return one batch at a time. For each batch,
   set `rowCount` to its number of rows and return one vector (a column of
   values) for every name in `request.columns`. Keep vectors in the same order
   as those names. Use `columnVector(values)` to make a vector from an array.
3. Include `rowCount` even when the request asks for zero columns. Check
   `request.signal` during the scan so it can stop if the signal is aborted.
4. Call `session.register(name, provider)` to give the table a name for SQL.

```ts
import { columnVector, SqlSession } from 'iceberg-sql';
import type { Column, SqlRow, TableProvider } from 'iceberg-sql';

const session = new SqlSession();
const columns: readonly Column[] = [
  { name: 'id', type: 'bigint' },
  { name: 'category', type: 'string' },
];
const rows: readonly SqlRow[] = [[1n, 'view'], [2n, 'purchase']];
const events: TableProvider = {
  columns,
  async *scan({ columns: requested, signal }) {
    signal?.throwIfAborted();
    yield {
      rowCount: rows.length,
      vectors: requested.map(({ name }) => {
        const index = columns.findIndex((column) => column.name === name);
        return columnVector(rows.map((row) => row[index] ?? null));
      }),
    };
  },
};

session.register('events', events);
```

Add `TableProviderOptimizationCapabilities` for row estimates, exact counts,
predicate pushdown, or column partition execution. Add
`TableProviderSnapshotCapabilities` for snapshot and metadata reads, and
`TableProviderWriteCapabilities` for append, partition replacement, and table
commands. Iceberg write adapters also provide SQL row mutation support. These
capabilities are separate from the core read contract. Use `IcebergColumn`
when a column needs Iceberg storage metadata such as its field type or write
default.

Use `memorySource(columns, rows)` for in-memory data. Each row is a `SqlRow`
array in column order, with one value per column. The helper requires unique
column names and matching row widths; supply values that match the declared
column types.

## Set session limits

Set limits when you create a session. A limit is the maximum allowed value.
Set it to a nonnegative safe integer.

```ts
const session = new SqlSession({
  limits: {
    maxRecursionLevel: 50,
    maxRecursionRows: 100_000,
    maxResultRows: 10_000,
    maxCollectedRows: 500,
    maxJoinComparisons: 1_000_000,
    maxWorkingMemoryBytes: 64 * 1024 * 1024,
    maxStringLength: 1_000_000,
  },
});
```

`maxResultRows` covers all output rows in both access modes, including
previews, scalar reads, streams, batches and analyzed queries. In this
example, a stream can deliver 10,000 rows across any number of batches.
`maxCollectedRows` bounds the array retained by `query()` or `preview()` to
500 rows. To keep a collection-only ceiling when upgrading a full-access
session, move that setting from `maxResultRows` to `maxCollectedRows`.

A per-call `maxResultRows` can tighten the session ceiling. The smallest
applicable ceiling wins. Zero allows an empty result. The first excess
row raises `SqlLimitError` with `limitName`, `limit`, and `actual`.
A tie reports `maxResultRows`. Use SQL `LIMIT` to return a smaller result
successfully.

Inspect `session.limits.effective` for the session ceilings, including
defaults. The effective collection ceiling includes the output ceiling.
Reuse `session.limits.configured` to keep explicit settings and automatic
spill behavior. Both snapshots are frozen.

```ts
const { configured, effective } = session.limits;
console.log(effective.maxCollectedRows); // 500
const exportSession = new SqlSession({
  limits: { ...configured, maxResultRows: 50_000 },
});
```

Each recursive CTE's limits include its first query, called the anchor. See
[recursive CTE compatibility](compatibility.md#sql-behavior).

`maxSqlLength` limits the statement length in UTF-16 code units.
`maxSqlTokens` counts SQL tokens after comments and spaces are removed.
`maxStringLength` caps SQL string values and string-expression results in
UTF-16 code units. It defaults to 1,000,000 in full-access and restricted
sessions.
SQL parsing supports up to 256 levels of nesting. An expression chain supports
up to 1,024 operators or wrappers.

`maxScannedRows` counts every row that table providers deliver for a statement.
It counts repeated scans and every row in each batch, even if a query later
filters those rows out. With this limit set, providers send rows in batches so
the session can count them before the query uses them. This also applies to
queries such as `COUNT(*)`.

`maxJoinComparisons` bounds candidate row or group pairs and expanded elements
examined across joins and `UNNEST` operations in a statement. It raises
`SqlLimitError` when the budget is exceeded.

`maxWorkingMemoryBytes` sets an estimated memory budget for each statement.
`SqlSession` defaults to full access, which uses a 256 MiB budget per
statement. Restricted sessions use 64 MiB by default. Set
`maxWorkingMemoryBytes: null` to allow unlimited working memory.
These parts of a query share that budget:

- Joins and sorts.
- Window functions, aggregate groups, and saved aggregate values.
- Keys used by `DISTINCT` and set operations.
- Subquery lookups.
- Recursive CTE rounds and reused CTE rows.
- Rows collected by `query()` or `preview()`.

The budget also applies to `stream()`, `explainAnalyze()`, and tracked reads
inside SQL writes.

When grouped `COUNT`, `SUM`, and `AVG` use the default all-rows semantics
(`DISTINCT` omitted), full sessions move them to temporary SQLite storage
at the default working-memory limit.
This applies to ordinary `GROUP BY` queries. Each grouping operator has a
2 GiB temporary-storage limit. Use `stream()` for large result sets. Automatic
spilling requires Node.js with the built-in SQLite module.

With an explicit `maxWorkingMemoryBytes`, set `maxAggregateSpillBytes` to
choose a disk limit and use disk storage from the beginning. Other aggregate
functions and grouping sets can use this option as well.

Set `maxAggregateSpillBytes` to use disk-backed grouping on Node.js. The value
limits each grouping operator's temporary SQLite database in bytes. The minimum
is 8192 bytes. Grouped rows are stored in the operating system's temporary
directory and removed when the stream closes, the query completes, or it
fails. This option requires Node.js with the built-in SQLite module.
Use a protected temporary directory for sensitive rows. After a process crash,
the system's temporary-file cleanup policy can remove remaining files.

```ts
const sql = new SqlSession({
  limits: {
    maxWorkingMemoryBytes: 64 * 1024 * 1024,
    maxAggregateSpillBytes: 1024 * 1024 * 1024,
  },
});
const query = 'SELECT tenant_id, COUNT(*) FROM orders GROUP BY tenant_id';
const { rows } = await sql.stream(query);
for await (const row of rows) {
  console.log(row);
}
```

The working-memory budget continues to cover the SQLite cache, individual
rows, and each group's aggregate state. Sorting, result collection, and
distinct values within a group use their usual budgets. Use `stream()` to
consume large result sets incrementally.

Set `maxJoinSpillBytes` to store the build side of hash joins in a temporary
SQLite database on Node.js. The limit applies to each join and includes its
index and outer-join match tracking. The working-memory budget covers the
SQLite cache and individual rows. Temporary files are removed when the stream
closes, the query completes, or it fails. The same temporary-directory
guidance applies to joins.

Full sessions on Node.js also move a hash join to SQLite when the default
working-memory budget is reached. Each join has a 2 GiB temporary-storage
limit by default. Set `maxJoinSpillBytes` to choose the limit and use disk
storage from the start of the join.

Full sessions on Node.js also spill full `ORDER BY` sorts to temporary
SQLite storage when the working-memory budget is reached. Each sort has a
2 GiB disk limit by default. Set `maxSortSpillBytes` alongside an explicit
`maxWorkingMemoryBytes` to choose the disk limit. The minimum is 8192 bytes.
Bounded top-N sorts retain only their best rows in memory. Use `stream()` to
read large sorted results incrementally. The engine cleans up temporary files
when the stream closes or the query ends, including on error.

If a statement needs more memory than the budget, it raises `SqlLimitError`
with the name of the responsible `operator` (a step in the query plan). When
the limit is set, `EXPLAIN ANALYZE` shows `peak_working_memory_bytes` on the
root operator.

With a budget set, aggregates process rows locally. Operators that would
collect results from workers also run locally. A set operation that uses a
hash table counts each key in its memory use. `UNION ALL` reads both inputs as
streams. Recursive CTE rounds share the budget for the previous and current
round.

On Node.js, `MERGE` moves a large source index to a temporary SQLite database
as it grows. The index and its cache count toward the working-memory budget.
The provider owns the merge operation and closes
the index when the operation finishes.
The temporary database uses the system temporary directory and is removed when
the merge finishes or is cancelled. Allow enough temporary disk space for the
source rows and their keys. Set the system temporary directory to a protected
location when working with sensitive data. After a process crash, use the
platform's temporary-file cleanup policy to remove any remaining files.
Browser runtimes keep the index in memory and apply the same budget.

The budget covers memory held by tracked query operators. Source reads,
caches, temporary expression values, and other state use separate memory.
Each concurrent statement gets its own budget. Use `stream()` to process output
one batch at a time. Call `stream()` again for a fresh
row cursor.

## Handle errors

Use `getSqlErrorCode(error)` to handle SQL errors by category. For example,
`TABLE_NOT_FOUND`, `MISSING_PARAMETER`, and `DIVISION_BY_ZERO` identify errors
in lookup, parameter binding, and query evaluation.

`SqlSyntaxError` extends `SqlError` and uses the code `SYNTAX_ERROR`.
It gives the start
(`offset`, `line`, `column`) and end
(`endOffset`, `endLine`, `endColumn`) of the error. The end position points to
the first character after the error. Use `sql.slice(offset, endOffset)` to
highlight the text. Offsets start at zero and count UTF-16 code units. Lines
and columns start at one. An error at the end of a statement has an empty
range. `SqlLimitError` uses the code `LIMIT_EXCEEDED` and includes `limitName`,
`limit`, `actual` and `unit`. A streaming query reports evaluation errors as you
read its rows. Use `isSqlLimitError` to handle particular settings.

```ts
import { isSqlLimitError } from 'iceberg-sql';

try {
  await session.query('SELECT id FROM events', { maxResultRows: 500 });
} catch (error) {
  if (!isSqlLimitError(error, 'maxResultRows', 'maxCollectedRows')) {
    throw error;
  }
  console.log(error.limitName, error.actual, error.unit, error.limit);
}
```

Catalog and storage errors keep the fields and causes from the provider.
Use `getIcebergErrorCode(error)` from `iceberg-typescript` to get the category
of an Iceberg error. Cancellation keeps the original reason from the signal.
For writes, `getSqlErrorCode(error)` also recognizes `COMMIT_STATE_UNKNOWN`.
Check whether the change was published before retrying.

## Expose a restricted SQL session

Set `access: 'restricted'` to let callers read registered tables through a
limited SQL session. Create one session for each set of access permissions.
In each session, register providers that return only the rows and columns
those callers may read.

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

Restricted sessions can query, stream, and explain plans for registered
tables. They return `ACCESS_DENIED` when a query tries to:

- Read an unregistered table.
- Write to a table, attach a catalog, or search a catalog.
- Read an automatic Iceberg metadata table.
- Select a snapshot or change range in SQL.

Your application can register a specific snapshot or metadata view when
callers have permission to read it.

Restricted sessions use these limits for each statement. Pass `limits` to set
values that fit the data and queries your application serves.

| Limit | Default |
| --- | ---: |
| `maxSqlLength` | 16,384 UTF-16 code units |
| `maxSqlTokens` | 1,024 tokens |
| `maxScannedRows` | 1,000,000 provider-delivered rows |
| `maxJoinComparisons` | 1,000,000 candidate pairs or expanded elements |
| `maxResultRows` | 10,000 output rows |
| `maxWorkingMemoryBytes` | 64 MiB of estimated working memory |
| `maxSortSpillBytes` | Automatic sort spilling off |
| `maxStringLength` | 1,000,000 UTF-16 code units per SQL string result |
| `maxRecursionLevel` | 100 levels per recursive binding |
| `maxRecursionRows` | 1,000,000 rows per recursive binding |

Use restricted mode with trusted providers and credentials that allow access
to the intended data. Pass an abort signal to set a deadline that the query
can observe. If callers need process isolation, run the session in a separate
OS-isolated process with its own credentials, CPU limit, and physical memory
limit.

## Query JSON and VARIANT data

Use `parse_json` to create a VARIANT value from JSON text. Read a nested value
with `variant_get`. For a `NULL` fallback on a conversion error, use
`try_variant_get`. Both functions accept JSON paths such as `$.customer.id`
and `$['customer id']`.

```sql
SELECT variant_get(parse_json('{"a": 7}'), '$.a', 'int');
SELECT try_variant_get(document, '$.customer.id', 'bigint') FROM events;
```

Use `get_json_object` to extract a value from JSON text. Use `from_json` with a
SQL schema string to produce typed structs, arrays, or maps, and `to_json` to
serialize those values back to JSON text.

```sql
SELECT get_json_object(payload_text, '$.customer.id') FROM events;
SELECT from_json(payload_text, 'id BIGINT, tags ARRAY<STRING>').id
FROM events;
SELECT to_json(from_json(payload_text, 'id BIGINT, tags ARRAY<STRING>'))
FROM events;
```

## Work with Iceberg

Register an open table with
`session.register('orders', icebergSource(table))`. This lets SQL use the
table's schema and storage adapter. Pass a table returned by
`catalog.loadTable()` directly to `icebergSource()`. Pass `{ fields }` to
select Iceberg fields or give a custom scan provider the schema it needs.
Use `explain()` to see which filters can help Iceberg skip files.
For a query on one table,
`COUNT(*)` can use Iceberg's count API, which accounts for deleted rows.

Use `VERSION AS OF` to select a snapshot by its ID, branch, or tag. Use
`TIMESTAMP AS OF` to read the table as it was at a specific time. A string
with a signed 64-bit integer selects a snapshot ID. Start branch and tag names
with a prefix such as `release-` so SQL reads them as names.

Query `orders.snapshots` to see the table's history. Query `orders.files` to
inspect its files.
For a REST table, register the loaded handle with `icebergSource()` to query
its metadata at the same loaded snapshot.

```ts
const table = await catalog.loadTable({
  namespace: ['reporting'], name: 'orders',
});
const db = new SqlSession().register('orders', icebergSource(table));
const files = await db.query('SELECT file_path FROM orders.files');
```

```sql
SELECT snapshot_id, committed_at, operation FROM orders.snapshots;
SELECT * FROM orders VERSION AS OF 'period_close';
SELECT * FROM orders TIMESTAMP AS OF '2026-01-31T23:59:59Z';
```

## Refresh a registered table

A provider registered with `session.register()` uses the table handle supplied
when it was created. To query a newer catalog snapshot, refresh that handle
and register its provider in a new session:

```ts
import { icebergSource, SqlSession } from 'iceberg-sql';

const orders = await catalog.loadTable({
  namespace: ['reporting'],
  name: 'orders',
});
const currentOrders = await orders.refresh();
const currentSession = new SqlSession().register(
  'orders',
  icebergSource(currentOrders),
);
const result = await currentSession.query('SELECT COUNT(*) FROM orders');
```

This keeps the session's schema and scan metadata aligned with the refreshed
table. For table names resolved through an attached catalog, use the catalog
adapter examples below.

Attach a catalog to find tables by name and create tables. Use
`icebergLocalCatalog()` with SQLite or PostgreSQL, and `icebergRestCatalog()`
with a REST catalog. `query()`, `stream()`, and `explain()` find catalog tables
when the query needs them.

Catalog adapters use `iterateNamespaces()` and `iterateTables()` when the
catalog provides them, streaming pages into SQL listings. A custom catalog can
continue to provide `listNamespaces()` and `listTables()` alone.

Use `SqlCatalogTable` and `SqlCatalogView` for SQL adapter return types.
Use `SqlSchemaEdit` for the schema-edit callback in SQL table adapters.

The REST adapter uses the `(parent, options)` namespace listing signature and
forwards the abort signal to catalog operations.

A table returned by a REST write uses its published snapshot for scans and row
counts by default. An explicit snapshot selection on a query takes precedence.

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
await db.execute(
  "CREATE VIEW lake.reporting.recent_events AS " +
    "SELECT * FROM lake.reporting.events WHERE event_time >= " +
    "TIMESTAMP '2026-01-01 00:00:00'",
);
await db.query("SELECT id FROM lake.reporting.recent_events");
await db.execute('DROP TABLE lake.reporting.events');
await db.execute('DROP TABLE IF EXISTS lake.reporting.archived_events PURGE');
```

The REST adapter forwards view reads and creation to the catalog. `DROP TABLE`
removes the catalog entry and preserves its files; `PURGE` asks the catalog to
remove them as well. Use `IF EXISTS` to succeed when the table is already absent.

For browser setup with a REST catalog, HTTP storage, and short-lived
credentials, see the "Query a browser table with SQL" guide in
`docs/configuration.md` in the
[iceberg-typescript repository][typescript-repo].

Use `writableIcebergSource(table)` to write to an open table. You can also
write through an attached catalog. `execute()` supports `INSERT`, `DELETE`,
`UPDATE`, and `MERGE INTO`. For `DELETE` and `UPDATE`, supported predicates
can become Iceberg filters. These include null-safe comparisons between a
column and a compatible literal or parameter.

Write to an Iceberg branch by adding `branch_<name>` to the target table name.
Create the branch first; the same target syntax works for `INSERT`, `UPDATE`,
`DELETE`, and `MERGE INTO`. Fast-forward the main branch after reviewing the
branch's contents:

```sql
ALTER TABLE lake.reporting.orders CREATE BRANCH candidate;
INSERT INTO lake.reporting.orders.branch_candidate
SELECT * FROM lake.reporting.new_orders;
CALL lake.system.fast_forward(
  table => 'reporting.orders', branch => 'main', to => 'candidate');
```

In `MERGE`, put equality keys in `ON` and action filters in `WHEN` clauses.
Each non-null key in the source must be unique. With a compatible Iceberg
provider, a source key with `NULL` can match `WHEN NOT MATCHED`. A target key
with `NULL` can match `WHEN NOT MATCHED BY SOURCE`.

For draft v4 tables, pass `{ update: { columnFiles: true } }` in
`ExecuteOptions` to store an `UPDATE` in a column file. Upgrade a writable
table with this procedure call. The catalog in the procedure path scopes the
`table` argument, which takes the form `namespace.table`:

```sql
CALL lake.system.upgrade_table(
  table => 'reporting.orders', format_version => 4
);
```

Use `FILE` columns and table `CHECK`, `UNIQUE`, and `PRIMARY KEY` constraints
with `format-version = 4`. A write default is the value used when an insert
omits a column. Format v3 supports literal defaults with `DEFAULT`. Format v4
also supports `DEFAULT CURRENT_TIMESTAMP`. Use
`ALTER TABLE ... ALTER COLUMN ... SET DEFAULT` to change a default, and
`DROP DEFAULT` to remove it.

```sql
CREATE TABLE lake.reporting.assets (
  id BIGINT,
  payload FILE,
  content_type STRING,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT positive_id CHECK (id > 0),
  CONSTRAINT primary_id PRIMARY KEY (id)
) TBLPROPERTIES ('format-version' = '4');
```

Add, validate, or remove a constraint after table creation with `ALTER TABLE`:

```sql
ALTER TABLE lake.reporting.assets ADD CONSTRAINT allowed_types
  CHECK (content_type IN ('text/plain', 'application/json'));
ALTER TABLE lake.reporting.assets VALIDATE CONSTRAINT allowed_types;
ALTER TABLE lake.reporting.assets DROP CONSTRAINT allowed_types;
```

Pass a `FILE` value from TypeScript with `file()`. Its `inline` field uses a
`SqlBinary` value created with `binary()`.

```ts
import { binary, file } from "iceberg-sql";

const payload = file({
  uri: null,
  offset: null,
  size: null,
  content_type: "text/plain",
  checksum: null,
  inline: binary(new TextEncoder().encode("hello")),
});
await db.execute(
  "INSERT INTO lake.reporting.assets (id, payload) VALUES (1, $1)",
  { parameters: [payload] },
);
```

If a queued write uses an older table schema, the session reports
`INVALID_OPERATION`. Run the statement again so it uses the current schema.
First check that the target columns still match the intended write.

Check the `kind` field in `ExecuteResult` to see the result type. A `write`
result also has an `operation` field. Both `append` and `overwrite` report
`rowsWritten`. Delete, update, and merge results report `rowsAffected` when
the provider gives an exact count. A `ddl` result
includes the command and says whether it was applied or skipped. An applied
`CREATE TABLE AS SELECT` result also includes `rowsWritten`. A `maintenance`
result means the procedure call completed. The result includes
`metadataLocation` when the provider supplies it, and `snapshotId` when the
provider identifies the newly committed Iceberg snapshot. A
`remove_orphan_files` result also includes `orphanFileCleanup`, which gives the
cleanup metadata location and candidate, deleted, and skipped file paths.

Timestamp values keep microsecond and nanosecond precision. In SQL, use
timestamp literals, casts, and `EXTRACT`. In TypeScript, use `timestamp()` and
`formatTimestamp()`. Window functions support groups (`PARTITION BY`), sorting
(`ORDER BY`), named windows, `ROWS` and `RANGE` frames, ranking, `LEAD`,
`LAG`, and aggregate functions over a window.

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

INSERT OVERWRITE TABLE lake.reporting.daily_sales
PARTITION (day = $1)
SELECT SUM(amount) AS gross FROM lake.reporting.orders WHERE day = $1;
```

`TABLE_CHANGES` reads changes after the start snapshot through and including
the end snapshot. Pass snapshot IDs or tag names. The optional fourth argument
`TRUE` pairs each row before and after a change, using the table's identifier
fields. `TABLE_APPENDS` reads rows added by append commits over the same range.
Use either function in a join or common table expression.

`CREATE TABLE AS SELECT` creates the table and writes its rows together when
the catalog supports staged creation. Add a column definition or a cast to
set a result type. `INSERT OVERWRITE … PARTITIONS` replaces the partitions
found in the query result and writes them in one snapshot. Static `PARTITION`
assignments fill their columns in each output row and constrain replacement to
those values, even for an empty query result. The query supplies values
for any remaining partition columns in the list.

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
  table => 'reporting.orders', older_than => $1, retain_last => 5,
  clean_expired_metadata => TRUE);
CALL lake.system.remove_orphan_files(
  table => 'reporting.orders', older_than => $1, dry_run => TRUE);
```

Schema edits keep Iceberg field IDs when you rename columns. Use `DROP COLUMN`,
`DROP PARTITION FIELD`, or `REPLACE PARTITION FIELD ... WITH ...` to change an
existing table. Snapshot expiration changes which snapshots remain in the
table's history. Set `clean_expired_metadata => TRUE` to prune schema and
partition spec definitions unused by retained snapshots.
Use `dry_run => TRUE` to inspect orphan cleanup candidates before deleting
files. The `execute()` result returns those paths in `orphanFileCleanup`.

### Register an existing Iceberg table

Use `execute()` with a catalog that supports registering tables. Pass the
table identifier and the path to its existing Iceberg metadata file.

```sql
CALL lake.system.register_table(
  table => 'reporting.orders', metadata_file => $1);
```

The result may include `metadataLocation`. It also returns
`current_snapshot_id`, `total_records_count`, and `total_data_files_count` as
nullable `bigint` values. The catalog applies its registration permissions
and storage rules.

For a catalog move, call `unregisterTable()` on the source
`iceberg-typescript` catalog, then pass its returned `metadataLocation` to
`register_table` on the destination. Keep one active catalog entry per
metadata file so commits follow one metadata pointer.

Before production reads, validate representative data files against the
metadata schema.

### Iceberg column types

| Iceberg field | SQL type |
| --- | --- |
| `int`, `long` | `integer`, `bigint` |
| `float`, `double` | `double` |
| `decimal(p,s)` | `decimal` |
| `boolean`, `string`, `date`, `time`, `variant` | Same type |
| `file` (v4) | `file` (`SqlFile`) |
| `uuid` | `string` |
| `binary`, `fixed[n]` | `binary` |
| `timestamp`, `timestamp_ns` | `timestamp` |
| `timestamptz`, `timestamptz_ns` | `timestamptz` |
| `struct`, `list`, `map` | Same type, using the declared nested schema |

Iceberg `long` uses SQL `BIGINT` and JavaScript `bigint`, preserving signed
64-bit values across scans and writes. Pass full-range values as `bigint`;
out-of-range SQL casts identify `BIGINT`, and Iceberg writes identify `long`,
with the `NUMERIC_OUT_OF_RANGE` error code.

### Query nested columns and inspect execution

Define nested Iceberg columns with `STRUCT<name: STRING>`, `ARRAY<INT>`, or
`MAP<STRING, INT>`. The SQL value types `SqlStruct`, `SqlList`, and `SqlMap`
can be query parameters or result values. Read struct fields with dot
notation, array items with zero-based indexes such as `items[0]`, and map
values by key. An array index outside the list raises `INVALID_ARRAY_INDEX`.
`WITH ORDINALITY` numbers rows starting at `1`.

```sql
SELECT o.customer.name, i.item.sku, i.position
FROM orders AS o
CROSS JOIN UNNEST(o.items) WITH ORDINALITY AS i(item, position);

EXPLAIN ANALYZE SELECT id FROM orders WHERE region = $1 LIMIT 100;
```

`UNNEST` turns list items into rows. For a map, it returns key and value
columns. Use `LEFT JOIN UNNEST … ON …` to keep rows with an empty or null
collection. Combine compatible query results with `UNION`, `INTERSECT`, or
`EXCEPT`; each supports the optional `ALL` keyword.

Use `TRY_CAST(value AS type)` to convert mixed input safely. For example,
`TRY_CAST(raw_amount AS DECIMAL(12,2))` returns a decimal for values in the
target format and range. Other inputs yield `NULL`.

Use `JOIN … USING (key)` to join tables with a shared key name. Use
`NATURAL JOIN` to join on every shared column. In `SELECT *`, shared keys come
first. A qualified name such as `orders.id` selects the key from that table.

Use `INTERVAL 7 DAYS` or `INTERVAL '1-2' YEAR TO MONTH` for calendar math,
timestamp filters, and `RANGE` windows. Use `formatInterval()` to display a
returned `SqlInterval` as SQL text.

Use `COUNT_IF`, `COUNT(DISTINCT a, b)`, `APPROX_COUNT_DISTINCT`,
`COLLECT_LIST`, `COLLECT_SET`, `MIN_BY`, `MAX_BY`, and statistical
aggregates such as `STDDEV_SAMP`, `CORR`,
and `REGR_SLOPE` in analytical queries. Add `OVER` to calculate an aggregate
for each window frame.

`APPROX_COUNT_DISTINCT(value)` uses a bounded sketch for approximate
cardinality. On a direct, unfiltered Iceberg scan, a registered Puffin Theta
estimate for the selected snapshot can supply the result. Puffin NDV estimates
also inform join planning.

Use `MEDIAN(value)` or `PERCENTILE(value, fraction)` for a continuous
percentile. `PERCENTILE_CONT(fraction) WITHIN GROUP (ORDER BY value)`
supports ordered input, including descending order. `PERCENTILE_DISC`
returns an observed value from the ordered input. Each fraction is between
zero and one. These functions ignore NULL input values.

`PERCENTILE_APPROX(value, fraction, accuracy)` uses a bounded summary.
Accuracy defaults to 10,000 and controls the maximum rank error. Supply an
array of fractions to return several percentiles together. The fraction and
accuracy must be constant within the query.

Use `GROUP BY ROLLUP(region, category)` to return detail rows, regional
subtotals, and a grand total. `GROUPING(region)` and
`GROUPING_ID(region, category)` show which level each row represents.

Use `WITH RECURSIVE` and `UNION ALL` to follow a hierarchy stored in Iceberg.
Each round reads rows produced by the previous round.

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

`EXPLAIN ANALYZE` runs the query and reports elapsed time and output row count
for each operator (query-plan step). The root operator reports `planning_ms`
for parsing, catalog lookup, and plan creation. It reports `execution_ms` for
the full query and `first_row_ms` for the time until the first output row.
An empty result has a `NULL` first-row time.

Iceberg scan measurements can report observed bytes, data files read, and the
number of files skipped. `storage_paths_read` counts the distinct storage
paths from which the scan observed bytes. This includes metadata and delete
files. Cached data can reduce the number of reads. Use `explainAnalyze()` to
receive the plan as a TypeScript object with `planningMs`, `executionMs`,
`firstRowMs`, and `storagePathsRead`.

An ordered query with a fixed `LIMIT` or `FETCH` uses a `TopN` operator to
keep the rows needed for the result. Eligible filters on a join input are
passed to its Iceberg scan so the scan can skip files. The join planner uses
row estimates from global aggregates, set operations, `LIMIT`, and `OFFSET` to
find small subquery inputs.

[typescript-repo]: https://github.com/Lakehouse-Typescript/iceberg-typescript
