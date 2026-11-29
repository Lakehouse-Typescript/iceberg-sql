# Compatibility

Use this guide to check whether your SQL, runtime, and Iceberg catalog work
together. `iceberg-sql` runs your queries. `iceberg-typescript` reads and writes
Iceberg tables and talks to the catalog.

The Apache Iceberg table specification defines how data and metadata are
stored. The REST Catalog specification defines catalog requests and commits.
[Table specification](https://iceberg.apache.org/spec/)

On this page

- [Verified Iceberg setups](#verified-iceberg-combinations)
- [Port queries from Spark or DuckDB](#port-queries-from-spark-and-duckdb)
- [Check reference results](#verify-results-with-reference-engines)
- [SQL behavior](#sql-behavior)
- [Runtime support](#runtime-support)

## Verified Iceberg combinations

- **Open `LocalTable` (v1, v2, v3)**
  Avro and Parquet reads, schema changes, historical snapshots, and `INSERT …
  SELECT`. The v2 and v3 cases include equality deletes.
- **SQLite catalog (v1, v2, v3)**
  Atomic CTAS, partitioned writes, `MERGE`, and reads after an external commit.
- **PostgreSQL catalog (v1, v2, v3)**
  Atomic CTAS, partitioned writes, `MERGE`, and reads after an external commit.
- **Java-backed REST fixture (v1, v2, v3)**
  Atomic CTAS, partitioned writes, `MERGE`, and reads after an external commit.
  Java reads the current and historical snapshots after a SQL write.

The workflow tests also cover v2 position deletes, v3 deletion vectors, and
table maintenance. One REST test changes the target table while a `MERGE`
is committing. It checks that the write reports a conflict and keeps the
table history. See
[package interoperability](package-interop.md) for the commands and
[Iceberg workflows](iceberg-workflows.md) for runnable examples.

## Port queries from Spark and DuckDB

- **Identifiers**. Use backticks for quoted identifiers and single quotes for
  strings. This spelling works with Spark and DuckDB 2.0. Convert
  double-quoted identifiers to backticks when porting queries to Iceberg SQL,
  where double quotes delimit strings.
  [Spark quoting][spark-identifiers] · [DuckDB quoting][duck-identifiers]
- **SELECT aliases and integer division**. Reuse a SELECT alias in a later
  expression by defining it in a subquery or CTE. Spark's `DIV` operator
  currently requires a rewrite when porting to Iceberg SQL.
- **Time travel**. Use an explicit timestamp when porting Spark Iceberg
  queries, for example `TIMESTAMP AS OF '2025-01-01T00:00:00Z'`.
  Integer epoch values use seconds in Spark Iceberg and milliseconds in
  Iceberg SQL. [Spark Iceberg time travel][spark-iceberg-time-travel]
- **Nested values**. Like Spark in ANSI mode, Iceberg SQL array subscripts
  start at `0` and raise an error for out-of-bounds positions. Iceberg SQL
  checks the full integer value, including large `BIGINT` indexes. For an
  older Iceberg SQL query or a DuckDB query, change the first element from
  `array_col[1]` to `array_col[0]`. `UNNEST … WITH ORDINALITY` starts at `1`.
  [Spark array bounds][spark-array-index] · [DuckDB list subscripts][duck-lists]
- **Tolerant casts**. `TRY_CAST(value AS type)` uses the supported `CAST`
  conversions and returns a typed `NULL` for malformed values or overflow.
  Unsupported casts and errors evaluating `value` still raise an error.
  [Spark ANSI functions][spark-ansi]
- **Null ordering**. Iceberg SQL and Spark place nulls first for ascending
  order and last for descending order. DuckDB defaults to nulls last. Add
  `NULLS FIRST` or `NULLS LAST` to make report ordering explicit in all three.
  [Spark ordering][spark-order] · [DuckDB ordering][duck-order]
- **Decimal results**. Iceberg SQL follows Spark's precision and scale for
  decimal arithmetic and aggregates. DuckDB returns floating-point values
  for decimal `/` and `AVG`. Use `CAST(… AS DECIMAL(p,s))`
  when a report requires a specific result scale.
  [Spark ANSI arithmetic][spark-ansi] · [DuckDB numbers][duck-numbers]

[spark-iceberg-time-travel]:
  https://iceberg.apache.org/docs/latest/spark-queries/
[spark-identifiers]: https://spark.apache.org/docs/4.1.3/sql-ref-identifier.html
[duck-identifiers]:
  https://duckdb.org/docs/2.0/sql/dialect/keywords_and_identifiers
[duck-lists]: https://duckdb.org/docs/2.0/sql/functions/list
[spark-array-index]:
  https://spark.apache.org/docs/4.1.3/sql-error-conditions.html
[spark-order]:
  https://spark.apache.org/docs/4.1.3/sql-ref-syntax-qry-select-orderby.html
[duck-order]: https://duckdb.org/docs/2.0/sql/query_syntax/orderby
[spark-ansi]: https://spark.apache.org/docs/4.1.3/sql-ref-ansi-compliance.html
[duck-numbers]: https://duckdb.org/docs/2.0/sql/data_types/numeric

## Verify results with reference engines

- **Spark 4.1.3** provides the reference result types and values for the SQL
  dialect. The [Spark ANSI check][spark-check] uses ANSI arithmetic and store
  assignment, case-insensitive lookup, and UTC. It checks decimal precision
  and scale along with exact integer and decimal values. Floating-point
  values use a numerical tolerance.
- **DuckDB 2.0** generates the data and independent reference results for
  [TPC-H SF1][tpch-check] and the [50-query TPC-DS suite][tpcds-check]. Exact
  numeric pairs compare exactly. When DuckDB returns a floating-point value
  and Iceberg SQL returns a decimal, the check allows half a unit at the
  decimal's scale plus `1e-12 × max(1, |reference|)`. At scale 6, decimal
  `25.522006` matches DuckDB's `25.522005853257337` for TPC-H Q01. The three
  revenue shares in TPC-DS Q58 account for the intermediate average, which
  Spark rounds to six decimal places before calculating the shares.

[spark-check]: benchmarks.md#check-spark-ansi-results
[tpch-check]: benchmarks.md#run-tpc-h-at-scale-factor-1
[tpcds-check]: benchmarks.md#run-the-tpc-ds-sf1-release-suite

## SQL behavior

- **Spark ANSI SQL**
  The reference suite uses Apache Spark 4.1.3 with ANSI arithmetic and store
  assignment, case-insensitive lookup, and UTC. Use backticks for identifiers
  and single or double quotes for strings. Double a backtick inside a name.
  SQL lookup keeps the stored names and Iceberg field IDs. Use `$1` and other
  positional parameters to bind values from TypeScript.
- **Numeric results**
  Fractional casts to integers truncate toward zero. Exponent literals such
  as `1e5` are doubles. Use `L` for a signed 64-bit integer, `F` for a
  single-precision float, and `BD` for an exact decimal exponent literal.
  Decimal arithmetic and `SUM` and `AVG` use Spark precision and scale rules
  and return exact TypeScript decimals. Give in-memory decimal columns a fixed
  `icebergType` such as `decimal(12,2)` to provide precision and scale metadata
  for expressions and CTAS.
  `CAST(… AS FLOAT)` and arithmetic between two `FLOAT` values round to
  single precision and preserve the Iceberg `float` type in CTAS. Division
  and arithmetic that mixes `FLOAT` with another numeric type use `DOUBLE`.
- **Analytics**
  Parameter binding, joins with `ON` or `USING`, `NATURAL JOIN`, CTEs,
  subqueries, aggregates, windows, set operations, nested projections, and
  `UNNEST`. Named joins put shared keys first in `SELECT *` and keep each side's
  key available by qualification.
  Ranking windows require `ORDER BY` and follow Spark’s frame rules.
  Aggregate windows support
  `FILTER (WHERE …)` as an Iceberg SQL extension.
- **Set operations**
  `UNION`, `INTERSECT`, and `EXCEPT` convert compatible input columns
  to a common type. For example, an integer combined with a string
  resolves to `BIGINT`, and a decimal combined with a string resolves
  to `DOUBLE`. Invalid input text raises a conversion error.
- **Inline tables**
  Use `FROM VALUES (1, 'open'), (2, 'closed') AS statuses(id, label)`
  to create a table for a query. Use `col1`, `col2`, and so on when you omit
  the column aliases. In the bare `FROM VALUES` form, supply one alias per
  column when you name the columns. [Spark inline tables][spark-inline]
- **Scalar functions**
  Spark semantics for `LOWER`, `UPPER`, `LENGTH`, `TRIM`, `CONCAT`, `ABS`,
  `ROUND`, `FLOOR`, `CEIL`, `POWER`, `IF`, `NVL`, `REPLACE`, `SPLIT`, and regex
  functions within the supported types. Regex patterns use the JavaScript
  regular expression engine. Text operations include `STARTSWITH`,
  `ENDSWITH`, `CONTAINS`, `INSTR`, `CONCAT_WS`, `LPAD`, `RPAD`,
  `SPLIT_PART`, `TRANSLATE`, `REPEAT`, and `REVERSE`.
  `CONCAT_WS` takes scalar values and lists and skips nulls after the
  separator. `REVERSE` also accepts lists.
  Date functions include `DATE_ADD`, `DATEDIFF`,
  `DATE_TRUNC`, and statement-stable `CURRENT_DATE` in UTC.
  Use explicit `TIMESTAMP_NTZ` and `TIMESTAMP_LTZ` for timestamp-sensitive
  queries. The embedded `TIMESTAMP` spelling uses wall-clock values.
  Casting an ISO date string to a timestamp uses midnight. For
  `TIMESTAMP_LTZ`, this is midnight UTC.
- **Pattern matching**
  Use `LIKE` or `ILIKE` with `%` and `_` wildcards. A backslash escapes
  a wildcard or another backslash. Use `ESCAPE '!'` to choose a different
  escape character, as in `LIKE '100!%' ESCAPE '!'`.
- **Comparisons and pagination**
  `<=>` and `IS NOT DISTINCT FROM` compare nulls explicitly. Ascending order
  places nulls first and descending order places them last. Strings use UTF-8
  byte order. Structs compare in schema field order, and nested nulls sort
  before non-null elements or fields. Use `NULLS FIRST`
  or `NULLS LAST` to choose placement explicitly.
  `LIMIT` and `FETCH FIRST … ROWS ONLY` work with `OFFSET`. Ordered pages retain
  at most `OFFSET + LIMIT` rows in the sort operator when the bound is finite.
- **Date comparisons**
  Comparisons with a `DATE` convert string values to dates, including joins,
  `IN`, and `BETWEEN`. Constant dates can drive Iceberg file pruning.
- **Intervals**
  ANSI and Spark multi-unit interval literals, calendar and duration arithmetic,
  `EXTRACT`, and temporal `RANGE` windows. The TypeScript API returns typed
  intervals with exact months or microseconds. Use date and timestamp expression
  results when writing to Iceberg. Constant interval thresholds can prune date
  and timestamp scans.
- **Aggregates**
  `COUNT` and `COUNT DISTINCT` accept tuples. `COUNT_IF`, boolean and bitwise
  aggregates, collections, `FIRST` and `LAST`, `MIN_BY` and `MAX_BY`, variance,
  standard deviation, skewness, kurtosis, covariance, correlation, and linear
  regression work in groups and windows. Use an ordered window to select the
  first or last value by a key.
- **Grouping sets**
  `GROUPING SETS`, `ROLLUP`, and `CUBE` compute detail and subtotal levels in
  one scan. `GROUPING` identifies keys omitted from a level, and `GROUPING_ID`
  returns the Spark-compatible bit mask. An empty input produces zero rows for
  these grouping operators.
- **Recursive CTEs**
  `WITH RECURSIVE` uses `UNION ALL` between an anchor and a recursive term with
  matching output types. Each round reads the previous round. The default limits
  are 100 levels, including the anchor as level 1, and 1,000,000 rows per
  binding. Set `MAX RECURSION LEVEL` on a binding to choose its depth limit.
  `SqlSession` accepts `limits.maxRecursionLevel` as a session ceiling and
  `limits.maxRecursionRows` to choose the row limit. If both a session ceiling
  and a binding depth are set, the lower value applies. A streaming outer
  `LIMIT` can end traversal early.
- **Correlated subqueries**
  Simple `EXISTS`, `IN`, `NOT IN`, and scalar subqueries accept comparison
  predicates that reference the outer row. Correlated scalar and membership
  aggregates use equality keys. With equality correlation, an ungrouped
  subquery can also use `HAVING` to filter its aggregate result.
- **Iceberg join scans**
  Single-input `ON` and `WHERE` predicates can prune files when pushing them
  preserves the join's matched and unmatched rows. Equality predicates can
  hash-join comma-separated inputs while each explicit join keeps its own scope.
  `EXPLAIN ANALYZE` reports storage reads and file pruning for both inputs.
- **Query diagnostics**
  Syntax errors carry start and exclusive end coordinates. `EXPLAIN ANALYZE`
  reports inclusive operator timing, query-level planning and execution
  timing, and first-row latency. Iceberg scans report distinct storage paths
  with observed reads when telemetry is available.
- **Time travel**
  `VERSION AS OF` accepts an exact snapshot ID or a branch or tag. A tag uses
  the referenced snapshot schema. A branch uses the current table schema.
  A string containing a signed 64-bit integer selects a snapshot ID.
  Use a prefix such as `release-` when naming a numeric branch or tag.
  `TIMESTAMP AS OF` accepts timestamp values and integer epoch milliseconds.
- **Incremental reads**
  `TABLE_APPENDS` and `TABLE_CHANGES` scan from an exclusive start snapshot
  through the selected end snapshot on providers that expose range reads.
- **Table creation**
  `CREATE TABLE` and `CREATE TABLE … AS SELECT` use a catalog. CTAS uses staged
  creation where the catalog supplies it.
- **Row changes**
  `INSERT`, partition overwrite, `UPDATE`, `DELETE`, and `MERGE` use a writable
  table or catalog. `UPDATE` and `DELETE` accept predicates that translate
  exactly to Iceberg filters, including `IS [NOT] DISTINCT FROM` and `<=>`
  between a column and a compatible literal or parameter. `MERGE` accepts
  equality keys between source and target columns, with action predicates in
  `WHEN` clauses. Non-null source keys must be unique and representable
  exactly in the target key type. With a compatible Iceberg provider, a
  source key containing NULL can reach `WHEN NOT MATCHED`, and a target
  key containing NULL can reach `WHEN NOT MATCHED BY SOURCE`.
  Exact integer and decimal
  conversions are supported across those numeric types. For floating-point
  zero keys, use an integral or decimal key column.
  Omitted fields use the Iceberg schema's write defaults.
- **Table maintenance**
  Registered writable tables and catalog adapters expose supported schema edits,
  partition changes, branch and tag creation, rollback, fast forward, file and
  manifest rewrites, and snapshot expiration.
- **Types**
  Boolean, int, long, float, double, string, date, decimal, timestamp and
  timestamp with time zone, struct, list, and map. Timestamp precision follows
  the Iceberg column type. SQL returns exact bigints and decimals through the
  TypeScript value API.
  SQL round-trips UUIDs as strings, binary and fixed values as
  `SqlBinary`, time values as `SqlTime` with exact microseconds since
  midnight, and v3 variants as `SqlVariant` with their encoded metadata and
  value bytes. Use `binary()` and `time()` to bind typed parameters, and
  `FIXED(n)` to declare a fixed-width byte column.

[spark-inline]:
https://spark.apache.org/docs/4.1.3/sql-ref-syntax-qry-select-inline-table.html

## Runtime support

Use Node.js 22.15.0 or later for the package. Node.js CI checks the minimum
version on Linux, macOS, and Windows, and Node.js 24 and 26 on Linux.

Import `iceberg-sql` from a browser or Cloudflare Workers bundler. The
installed-package check runs parameterized queries, streaming, exact numeric
aggregation, profiling, and restricted reads in Chromium, Firefox, WebKit,
and local `workerd`. The package uses web-standard APIs for these entry points.

Use the REST catalog adapter with a browser- or Workers-compatible
`iceberg-typescript` client and storage adapter. Use the local catalog and
filesystem examples on Node.js. The [Chromium Iceberg workloads][web-bench]
exercise Iceberg snapshots, metadata, and appends through the REST client.

[web-bench]: ../bench/browser/README.md

See [package verification](package-interop.md#verify-browser-and-workers-builds)
for the runtime checks.
