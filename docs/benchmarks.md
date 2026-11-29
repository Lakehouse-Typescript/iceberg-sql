# Benchmarks

Use these benchmarks to measure performance in the browser or run standard
SQL workloads. Run the commands in your local copy of the repository.

On this page

- [Browser workloads](#browser-performance)
- [TPC-H at scale factor 1](#run-tpc-h-at-scale-factor-1)
- [TPC-DS at scale factor 1](#run-the-tpc-ds-sf1-release-suite)

## Browser performance

Run 30 [browser workloads](../bench/browser/README.md) on Iceberg v2 tables.
The benchmark runs Chromium without a window and uses both Iceberg SQL and
the browser build of Iceberg TypeScript.

## Run TPC-H at scale factor 1

Use Node.js 24 or later, DuckDB 2.0 or later with the `tpch` extension, and a
built `iceberg-typescript` checkout or installed package. DuckDB generates the
benchmark data and reference results. The query runner reads pinned Iceberg
snapshots through `iceberg-typescript` and executes the SQL in `iceberg-sql`.
[DuckDB TPC-H generator](https://duckdb.org/docs/2.0/core_extensions/tpch)

```sh
npm ci
npm run build
npm test

# Set DUCKDB_BIN if the DuckDB CLI is outside PATH.
iceberg_checkout=/path/to/iceberg-typescript
export ICEBERG_TABLE_MODULE="$iceberg_checkout/dist/entrypoints/table.js"
npm run tpch:prepare
npm run tpch:register
npm run tpch:run
```

The fixture defaults to `.benchmark/sf1`. Run a subset with
`npm run tpch:run -- .benchmark/sf1 5 18 21`. The runner verifies SF1 table
cardinalities, compares result column names and rows against DuckDB, and exits
with a failure status if any comparison fails. See the
[reference comparison rules][result-checks] for exact and floating-point values.

[result-checks]: compatibility.md#verify-results-with-reference-engines

### Compare with Spark on the same snapshots

Use `spark-submit` with an Apache Iceberg Spark runtime JAR for your Spark
version. Run each engine in a separate invocation on the same machine. Both
runners read the metadata locations in `iceberg.json` and time SQL execution
through result collection. The JSON reports contain each sample, the median
for each query, and the sum of those medians.

```sh
npm run tpch:run -- .benchmark/sf1 --warmup 1 --repeat 3 \
  --report .benchmark/iceberg-sql.json

spark-submit --master 'local[*]' --jars "$ICEBERG_SPARK_RUNTIME_JAR" \
  --conf spark.ui.enabled=false --conf spark.sql.session.timeZone=UTC \
  --conf spark.sql.shuffle.partitions=40 \
  bench/run-tpch-spark.py .benchmark/sf1 --warmup 1 --repeat 3 \
  --report .benchmark/spark.json

node bench/compare-tpch.ts .benchmark/iceberg-sql.json .benchmark/spark.json
```

Add `--per-query` to check that Iceberg SQL has a faster median and slowest
measured run for each query. Times in the comparison are in seconds.

Spark runs the same 22 queries and checks each result against the DuckDB
fixture. The runner uses Spark's equivalent three-argument `SUBSTRING` syntax
for Q22 and accounts for Spark's declared decimal scale when checking averages
and division.
[Spark Iceberg setup](https://iceberg.apache.org/spark-quickstart/)

The [20 Iceberg SQL workloads](../bench/sql-workloads/README.md) use the same
SF1 tables for a separate comparison with Spark's JVM SQL engine.

## Run the TPC-DS SF1 release suite

Use Node.js 24, DuckDB 2.0 with the `tpcds` extension, and
`iceberg-typescript`. The suite registers 24 SF1 tables and compares 50
queries against DuckDB. The runner checks column counts and compares rows in
order by column position. It converts quoted identifier aliases to backticks
and applies the same [reference comparison rules][result-checks] as TPC-H.

```sh
npm run tpcds:prepare
npm run tpcds:register
npm run tpcds:run
```

The fixture defaults to `.benchmark/tpcds-sf1`. Set `DUCKDB_BIN` for a DuckDB
executable outside `PATH`. Set `DUCKDB_TPCDS_EXTENSION` to load a signed
extension file from disk, and `ICEBERG_TABLE_MODULE` to use a built
`iceberg-typescript` checkout. To compare specific queries, pass their IDs to
both `prepare` and `run` after the fixture path.

### Check Spark ANSI results

Use Spark 4.1.3 with a matching Iceberg Spark runtime JAR. Generate expected
results directly from Spark on the registered snapshots. The comparison
checks declared result types and values, using tolerance for floating-point
values and exact comparison for integers and decimals.

```sh
node bench/spark-manifest.ts .benchmark/tpcds-sf1 .benchmark/manifest.json
spark-submit --master 'local[*]' --jars "$ICEBERG_SPARK_RUNTIME_JAR" \
  --conf spark.ui.enabled=false \
  bench/spark-reference.py .benchmark/manifest.json .benchmark/reference.json
node bench/compare-spark.ts .benchmark/reference.json
```

Use `.benchmark/sf1` for TPC-H or the Iceberg workload `bundle.json` to check
the smaller workload suite. Each manifest records SQL rewrites alongside
the affected queries. The test fixture in `test/fixtures` also uses Spark
4.1.3. Regenerate it with `spark-submit --master 'local[2]'` by passing
`bench/spark-reference.py`, `test/fixtures/spark-ansi-cases.json`, and
`test/fixtures/spark-ansi-reference.json`.
