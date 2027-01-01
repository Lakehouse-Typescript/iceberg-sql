# Compatibility

[Project overview](../README.md) · [Quick start](../README.md#quickstart) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

Use this guide to see which Iceberg setups have been tested, adapt a query
from Spark or DuckDB, and check which SQL features work. `iceberg-sql` runs
SQL. `iceberg-typescript` reads and writes Iceberg tables and connects to
catalogs. A snapshot is a saved version of a table. A catalog stores table
names and their locations.

The Apache Iceberg specification describes how tables store data and
metadata. The REST Catalog specification describes requests and commits between
apps and catalogs.
[Table specification](https://iceberg.apache.org/spec/)

On this page

- [Tested Iceberg setups](#verified-iceberg-combinations)
- [Adapt queries from Spark or DuckDB](#adapt-queries-from-spark-and-duckdb)
- [Compare results with Spark and
  DuckDB](#verify-results-with-reference-engines)
- [SQL behavior](#sql-behavior)
  - [Query syntax and results](#query-syntax-and-results)
  - [Functions and expressions](#functions-and-expressions)
  - [Aggregates and subqueries](#aggregates-and-subqueries)
  - [Iceberg reads and writes](#iceberg-reads-and-writes)
  - [Iceberg types](#iceberg-types)
- [Runtime support](#runtime-support)

## Verified Iceberg combinations

- **Open `LocalTable` tables (v1, v2, v3, draft v4)**
  Tests read Avro and Parquet files, change schemas, read older snapshots, and
  run `INSERT … SELECT`. Version 2 and 3 tests include equality deletes, which
  remove rows by matching column values. Draft v4 tests cover manifests (lists
  of data files), `FILE` values, column-file updates, merge-on-read deletion
  vectors, constraints, write defaults, and table upgrades.
- **SQLite catalog (v1, v2, v3, draft v4)**
  Tests use `CREATE TABLE AS SELECT` (CTAS) to create a table and write its
  rows in one commit. They also write partitioned data, run `MERGE`, upgrade to
  v4, write `FILE` values and column files, check constraints and write
  defaults, and read changes made by another client.
- **PostgreSQL catalog (v1, v2, v3)**
  Tests create a table and write its rows together in one commit, write
  partitioned data, run `MERGE`, and read changes made by another client.
- **Java-backed REST catalog (v1, v2, v3)**
  Tests create a table and write its rows together in one commit, write
  partitioned data, run `MERGE`, and read changes made by another client. Java
  also reads the current and older snapshots after SQL writes.

The workflow tests also cover v2 position deletes, v3 and v4 deletion vectors,
v4 column files, and table maintenance. One REST test changes the target table
while `MERGE` is saving its results. The test checks that the write reports a
conflict and preserves the table history. See
[package interoperability](package-interop.md) for the commands and
[Iceberg workflows](iceberg-workflows.md) for runnable examples.

## Adapt queries from Spark and DuckDB

- **Names and quotes.** Use backticks for column and table names. Use single
  quotes for text. These rules work with Spark and DuckDB 2.0. In Iceberg SQL,
  double quotes mark text, so change double-quoted names to backticks.
  [Spark quoting][spark-identifiers] · [DuckDB quoting][duck-identifiers]

  `SELECT "cents"` returns the text `cents`. To select the column, write
  ``SELECT `cents` FROM orders``.
- **Aliases and integer division.** To use a `SELECT` alias in a later
  expression, put the query in a subquery or common table expression (CTE).
  Use `DIV` for integer division.
- **Read an older table version.** Use a timestamp, for example
  `TIMESTAMP AS OF '2025-01-01T00:00:00Z'`. Integer timestamps use seconds in
  Spark Iceberg and milliseconds in Iceberg SQL.
  [Spark Iceberg time travel][spark-iceberg-time-travel]
- **Nested values.** In Spark ANSI mode and Iceberg SQL, array indexes start
  at `0`. An index outside the array raises an error. For a large `BIGINT`
  index, Iceberg SQL checks the full integer value. When moving a query from
  DuckDB or an older Iceberg SQL version, change `array_col[1]` to
  `array_col[0]`. `UNNEST … WITH ORDINALITY` starts counting at `1`.
  [Spark array bounds][spark-array-index] · [DuckDB list subscripts][duck-lists]
- **Try a cast.** `TRY_CAST(value AS type)` uses the same conversions as
  `CAST`. Choose a compatible source and target type pair. Format and
  range errors return a typed `NULL`.
  Incompatible pairs and input evaluation failures raise an error.
  [Spark ANSI functions][spark-ansi]
- **Sort order for null values**. Iceberg SQL and Spark put nulls first in
  ascending (`ASC`) order and last in descending (`DESC`) order. DuckDB puts
  nulls last by default. Add `NULLS FIRST` or `NULLS LAST` to set the same
  order in all three.
  [Spark ordering][spark-order] · [DuckDB ordering][duck-order]
- **Decimal results**. Iceberg SQL follows Spark's precision and scale rules
  for decimal math and aggregates. DuckDB returns floating-point values for
  decimal division (`/`) and `AVG`. Use `CAST(… AS DECIMAL(p,s))` when a
  report needs a specific number of decimal places.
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

- **Spark 4.1.3** supplies the expected result types and values for the SQL
  dialect. The [Spark ANSI check][spark-check] uses ANSI arithmetic and type
  assignment, case-insensitive name lookup, and UTC. It checks decimal
  precision and scale, and exact integer and decimal values. It allows a
  numerical tolerance for floating-point values.
- **DuckDB 2.0** creates the data and expected results for
  [TPC-H SF1][tpch-check] and the [50-query TPC-DS suite][tpcds-check].
  Integer and decimal results
  compare exactly when both engines return the same type. When DuckDB returns
  a floating-point value and Iceberg SQL returns a decimal, the check allows
  half a unit at the decimal's scale plus `1e-12 × max(1, |reference|)`. For
  example, at scale 6, decimal `25.522006` matches DuckDB's
  `25.522005853257337` for TPC-H Q01. For TPC-DS Q58, the check accounts for
  Spark rounding an intermediate average to six decimal places before it
  calculates the three revenue shares.

[spark-check]:
https://github.com/Lakehouse-Typescript/iceberg-sql/blob/main/docs/benchmarks.md
[tpch-check]:
https://github.com/Lakehouse-Typescript/iceberg-sql/blob/main/docs/benchmarks.md
[tpcds-check]:
https://github.com/Lakehouse-Typescript/iceberg-sql/blob/main/docs/benchmarks.md

## SQL behavior

The sections below group SQL syntax and results, expressions, advanced queries,
and Iceberg table behavior.

### Query syntax and results

- **Spark ANSI SQL**
  The reference suite uses Apache Spark 4.1.3 with ANSI arithmetic and type
  assignment, case-insensitive lookup, and UTC. Use backticks for names and
  single or double quotes for strings. Double a backtick inside a name. SQL
  lookup keeps stored names and Iceberg field IDs. Use `$1` and other
  numbered parameters to pass values from TypeScript.
- **Numeric results**
  Casting a fractional value to an integer drops the fraction and rounds
  toward zero. Exponent values such as `1e5` use `DOUBLE`. Add `L` for a
  signed 64-bit integer, `F` for a single-precision float, and `BD` for an
  exact decimal exponent value.

  Decimal math, `SUM`, and `AVG` follow Spark's precision and scale rules and
  return exact TypeScript decimals. Give an in-memory decimal column a fixed
  `icebergType`, such as `decimal(12,2)`, to provide precision and scale for
  expressions and `CREATE TABLE AS SELECT`.

  `CAST(… AS FLOAT)` and math between two `FLOAT` values round to single
  precision. `CREATE TABLE AS SELECT` keeps the Iceberg `float` type. Division
  and math between `FLOAT` and another number use `DOUBLE`.
- **Analytics**
  Queries support parameters, joins with `ON` or `USING`, `NATURAL JOIN`,
  common table expressions (CTEs), subqueries, aggregates, windows, set
  operations, nested columns, and `UNNEST`. With a named join, `SELECT *` puts
  shared keys first. Use a table name to select that table's copy of a key.
  Ranking windows need `ORDER BY` and follow Spark's frame rules. As an
  Iceberg SQL extension, aggregate windows support `FILTER (WHERE …)`.
- **Set operations**
  `UNION`, `INTERSECT`, and `EXCEPT` convert compatible columns from both
  queries to one type. For example, an integer and a string resolve to
  `BIGINT`. A decimal and a string resolve to `DOUBLE`. Use numeric text
  for these conversions. Other text raises a conversion error.
- **Inline tables**
  Use `FROM VALUES (1, 'open'), (2, 'closed') AS statuses(id, label)` to make
  a table inside a query. If you leave out column names, SQL uses `col1`,
  `col2`, and so on. When you name the columns in the bare `FROM VALUES` form,
  give one name for each column. [Spark inline tables][spark-inline]

### Functions and expressions

- **Spatial values**
  `ST_GeomFromWKB` and `ST_GeogFromWKB` construct geometry and geography
  values from WKB. Their default SRIDs are `0` and `4326`, respectively.
  `ST_AsBinary` writes WKB in `NDR` (default) or `XDR` byte order.
  `ST_SRID` reads the SRID and `ST_SetSRID` assigns a registered SRID while
  preserving the coordinates. Hex literals and `HEX` / `UNHEX` are also supported.

  ```sql
  SELECT ST_SRID(ST_GeogFromWKB(X'0101000000000000000000F03F0000000000000040'));
  SELECT HEX(ST_AsBinary(
    ST_GeomFromWKB(X'0101000000000000000000F03F0000000000000040'), 'XDR'
  ));
  ```

  Iceberg v3 columns support `GEOMETRY(3857)` and `GEOGRAPHY(4326)` type
  declarations. Iceberg CRS names can use `OGC:CRS84`, `EPSG:<id>`,
  `ESRI:<id>`, or `srid:0`. The registry follows Spark's PROJ 9.8.1
  [SRID data](https://github.com/apache/spark/commit/b6006125f968).
  WKB supports the seven standard geometry types,
  including Z and M dimensions and mixed byte orders in collections.


- **Scalar functions**
  Supported types use Spark behavior for `LOWER`, `UPPER`, `LENGTH`, `TRIM`,
  `CONCAT`, `ABS`, `ROUND`, `FLOOR`, `CEIL`, `POWER`, `IF`, `NVL`, `REPLACE`,
  `SPLIT`, `SQRT`, `LN`, `EXP`, and regex functions. Regex matching uses a
  bounded, linear-time
  engine for a subset of Spark's syntax. Supported escapes include
  `\s` (including vertical tab), `\h`, `\v`, and `\R`. The `\Z` soft-end
  anchor is also supported.

  Text functions include `STARTSWITH`, `ENDSWITH`, `CONTAINS`, `INSTR`,
  `CONCAT_WS`, `LPAD`, `RPAD`, `SPLIT_PART`, `TRANSLATE`, `REPEAT`, and
  `REVERSE`. `CONCAT_WS` accepts values and lists. It skips null values after
  the separator. `REVERSE` also accepts lists.

  Collection functions include `ARRAY_LENGTH(array, 1)` and `CARDINALITY` for
  arrays and maps.

  `TO_DATE` and `TO_TIMESTAMP` accept ISO input or date and time patterns
  using `y`, `M`, `d`, `D`, `H`, `m`, `s` and `S`. Use `MMM` or `MMMM` for
  English month names and `D` for the day of the year. A pattern parses
  text inputs. Typed dates and timestamps convert directly. Use fixed widths
  for compact dates such as `yyyyMMdd` or `yyyyDDD`. Calendar fields and
  day of year must describe the same date. Patterns with `X`, `x` and `Z`
  apply the offset before selecting the UTC date. For example, `DATE_FORMAT`
  writes UTC as `Z` with `XXX` and as `+00:00` with `xxx`.

  `MONTHS_BETWEEN` compares the UTC calendar days and uses whole seconds
  for fractional months. Matching days of the month and pairs of month-end
  dates give whole months. `NEXT_DAY` accepts full English weekday names or
  their first two or three letters, in any case.

  `TINYINT` and `SMALLINT` casts
  check signed 8-bit and 16-bit ranges and use the engine's integer value type.

  Date functions include `DATE_ADD`, `DATEDIFF`, `DATE_TRUNC`, and
  `CURRENT_DATE`. `CURRENT_DATE` and `CURRENT_TIMESTAMP` each support bare and
  function-call forms, use UTC, and return one stable value per statement. For
  queries that depend on timestamps, use
  `TIMESTAMP_NTZ` or `TIMESTAMP_LTZ`. The plain `TIMESTAMP` type stores
  wall-clock values. Casting an ISO date string to a timestamp sets the time
  to midnight. Timestamp literals with `Z`, a UTC offset or a named zone
  such as `Europe/Berlin` are timezone-aware. Offsets can use
  `+02`, `+0230`, or `+02:30` syntax.
  For `TIMESTAMP_LTZ`, midnight means midnight UTC.
- **Pattern matching**
  Use `LIKE` or `ILIKE` with `%` and `_` wildcards. A backslash marks a
  wildcard or another backslash as a literal character. Choose another
  escape character with `ESCAPE '!'`, for example,
  `LIKE '100!%' ESCAPE '!'`.
- **Comparisons and pagination**
  `<=>` and `IS NOT DISTINCT FROM` compare null values explicitly. In
  ascending order, nulls come first; in descending order, they come last.
  Strings sort by their UTF-8 bytes. Structs sort by their schema field order.
  Within nested values, nulls sort before non-null values. Use `NULLS FIRST`
  or `NULLS LAST` to choose the order.

  `LIMIT` and `FETCH FIRST … ROWS ONLY` can use `OFFSET`. For an ordered page
  with a fixed limit, the sort operator keeps at most `OFFSET + LIMIT` rows.
- **Date comparisons**
  When a comparison uses a `DATE`, SQL converts string values to dates. This
  applies to joins, `IN`, and `BETWEEN`. A constant date can help Iceberg skip
  files whose date ranges fall outside the filter. Comparing
  `CAST(timestamp_column AS DATE)` with a constant date can also skip files
  using UTC day boundaries.
- **Intervals**
  SQL supports ANSI and Spark interval literals with multiple units, calendar
  and duration math, `EXTRACT`, and time-based `RANGE` windows. TypeScript
  returns intervals with exact months or microseconds. Use date and timestamp
  results from SQL expressions when writing to Iceberg. A fixed interval value
  can help Iceberg skip date and timestamp files.

### Aggregates and subqueries

- **Aggregates**
  `COUNT` and `COUNT DISTINCT` accept multiple values as a tuple. Queries can
  use `COUNT_IF`, `APPROX_COUNT_DISTINCT`, boolean and bitwise aggregates,
  collection functions, `FIRST`, `LAST`, `MIN_BY`, and `MAX_BY`. They
  also support variance,
  standard deviation, skewness, kurtosis, covariance, correlation, and linear
  regression. These functions work in groups and windows. Use a window with
  `ORDER BY` to select the first or last value by a key.
- **Ordered text aggregation**
  `LISTAGG` and `STRING_AGG` join non-NULL values with an optional constant
  delimiter. Use `WITHIN GROUP (ORDER BY …)` for a defined order and
  `FILTER (WHERE …)` to select rows. A NULL delimiter acts as an empty
  delimiter. Empty or all-NULL groups return NULL. With `DISTINCT`, the
  ordering expression must match the aggregated expression.

  ```sql
  SELECT customer_id,
         LISTAGG(item_name, ', ')
           WITHIN GROUP (ORDER BY purchased_at, item_name)
           FILTER (WHERE purchased_at IS NOT NULL) AS items
  FROM purchases
  GROUP BY customer_id;
  ```

  Binary values can use a binary delimiter and retain their original bytes.
- **Percentiles**
  `MEDIAN` and `PERCENTILE` interpolate numeric values. Use
  `PERCENTILE_CONT` or `PERCENTILE_DISC` with `WITHIN GROUP (ORDER BY …)`
  for ordered input. `PERCENTILE_APPROX` accepts an optional accuracy and
  an array of fractions. NULL input values are skipped.
- **Grouping sets**
  `GROUPING SETS`, `ROLLUP`, and `CUBE` return details and subtotals in one
  scan. `GROUPING` shows which keys are missing from a subtotal. `GROUPING_ID`
  returns a bit mask that follows Spark's format. Empty input produces an empty
  result.
- **Recursive CTEs**
  `WITH RECURSIVE` uses `UNION ALL` to combine the first query (the anchor)
  with a query that reads its previous results (the recursive term). Both
  queries need matching output types. Each round uses rows from the round
  before it. The defaults are 100 levels, including the anchor as level 1,
  and 1,000,000 rows per binding. Set `MAX RECURSION LEVEL` on a binding to
  choose its depth limit. `SqlSession` accepts `limits.maxRecursionLevel` as
  the session's maximum depth and `limits.maxRecursionRows` as the row limit.
  When both the session and binding set a depth, SQL uses the lower value. An
  outer streaming `LIMIT` can stop the traversal early.
- **Correlated subqueries**
  Simple `EXISTS`, `IN`, `NOT IN`, and scalar subqueries can compare values
  from the outer query. Correlated scalar and membership aggregates use
  equality keys. With equality correlation, a global aggregate subquery can
  use `HAVING` to filter its single group, even when `GROUP BY` is omitted.

### Iceberg reads and writes

- **REST metadata tables**
  Attach a REST catalog with `icebergRestCatalog(catalog)` to query metadata
  tables such as `orders.snapshots` and `orders.files` across supported core
  versions. Directly registered table handles can query metadata tables when
  their `scanMetadata()` method is available. Catalog-backed history scans
  check the loaded metadata location. Reload and retry if the table changes.
- **Iceberg join scans**
  A filter in `ON` or `WHERE` can help a table scan skip files when doing so
  keeps the same matched and unmatched rows. Equality filters can use a hash
  join for comma-separated tables. Each explicit join keeps its own scope.
  `EXPLAIN ANALYZE` reports storage reads and skipped files for both inputs.
- **Query diagnostics**
  Syntax errors include the start and end positions of the error. The
  `EXPLAIN ANALYZE` command reports time for each operator, total planning and
  execution time, and time until the first row. When storage measurements are
  available, Iceberg scans report how many distinct storage paths they read.
- **Time travel**
  `VERSION AS OF` accepts a snapshot ID, branch, or tag. A tag uses the
  schema from its snapshot. A branch uses the table's current schema. A string
  containing a signed 64-bit integer selects a snapshot ID. Start a numeric
  branch or tag name with a prefix such as `release-` so SQL reads it as a
  name. `TIMESTAMP AS OF` accepts timestamps and integer epoch milliseconds.
- **Incremental reads**
  `TABLE_APPENDS` and `TABLE_CHANGES` read from after the start snapshot up
  to and including the selected end snapshot. The table provider must support
  reading a snapshot range.
- **Table creation**
  Use a catalog with `CREATE TABLE` or `CREATE TABLE … AS SELECT`. When the
  catalog supports staged creation, CTAS creates the table and its data
  together.
- **Row changes**
  Use a writable table or catalog for `INSERT`, partition overwrite,
  `UPDATE`, `DELETE`, and `MERGE`. `UPDATE` and `DELETE` accept filters that
  Iceberg can represent exactly. Supported filters include
  `IS [NOT] DISTINCT FROM` and `<=>` between a column and a compatible literal
  or parameter.

  `MERGE` uses equality comparisons between source and target columns. Put
  action filters in `WHEN` clauses. Each non-null source key must be unique
  and convert exactly to the target key type. With a compatible Iceberg
  provider, a source key containing `NULL` can reach `WHEN NOT MATCHED`; a
  target key containing `NULL` can reach `WHEN NOT MATCHED BY SOURCE`.
  Integer and decimal key values can convert exactly between those types. For
  floating-point keys that can be zero, use an integer or decimal key column.
  When a write omits a field, Iceberg uses that field's write default.
- **Table maintenance**
  Writable tables and catalog adapters support schema and partition changes,
  branch and tag creation, rollback, fast forward, file and manifest rewrites,
  and snapshot expiration.

### Iceberg types

- **Types**
  SQL supports Boolean, integer, long, float, double, string, date, decimal,
  timestamp, timestamp with time zone, struct, list, and map columns.
  Timestamp precision follows the Iceberg column type. The TypeScript value
  API keeps bigints and decimals exact.

  SQL reads UUID values as strings, binary and fixed values as `SqlBinary`,
  and time values as `SqlTime` with exact microseconds since midnight. V3
  variant columns use `SqlVariant`, which keeps their metadata and value
  bytes. Use `binary()` and `time()` to pass typed parameters, and `FIXED(n)`
  to declare a fixed-width byte column. V4 `FILE` columns use `SqlFile` values
  for inline bytes or external locations.

[spark-inline]:
https://spark.apache.org/docs/4.1.3/sql-ref-syntax-qry-select-inline-table.html

## Runtime support

Use Node.js 22.15.0 or later. CI checks this minimum version on Linux, macOS,
and Windows. It also checks Node.js 24 and 26 on Linux.

Import `iceberg-sql` in a browser or Cloudflare Workers project. The installed
package check runs parameterized queries, streams, exact numeric aggregates,
query profiles, and restricted reads in Chromium, Firefox, WebKit, and
Cloudflare's local Workers runtime (`workerd`). These entry points use web
standard APIs.

Use the REST catalog adapter with browser- or Workers-compatible
`iceberg-typescript` and storage adapters. Use the local catalog and filesystem
examples on Node.js. The [Chromium Iceberg workloads][web-bench] read snapshots
and metadata, and append rows through the REST client.

[web-bench]:
https://github.com/Lakehouse-Typescript/iceberg-sql/tree/main/benchmarks

See [package verification](package-interop.md#verify-browser-and-workers-builds)
for the runtime checks.
