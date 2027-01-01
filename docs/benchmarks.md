# Benchmarks

[Project overview](../README.md) · [Quick start](../README.md#quickstart) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

Use these benchmarks to measure browser performance or run standard SQL
workloads. Run the commands from your local copy of the repository.

On this page

- [Browser workloads](#browser-performance)
- [TPC-H at scale factor 1](#run-tpc-h-at-scale-factor-1)
- [TPC-DS at scale factor 1](#run-the-tpc-ds-sf1-release-suite)
- [Retail operations workloads](#retail-operations-workloads)

## Browser performance

Run 30 [browser workloads](../benchmarks/browser/README.md) on Iceberg v2
tables.
The benchmark runs Chromium in headless mode. It uses Iceberg SQL and
the browser version of Iceberg TypeScript.

## Run TPC-H at scale factor 1

Use Node.js 24 or later, DuckDB 2.0 or later with the `tpch` extension, and a
built or installed version of `iceberg-typescript`. DuckDB creates the
benchmark data and expected results. The query runner reads selected Iceberg
snapshots with `iceberg-typescript` and runs the SQL with `iceberg-sql`.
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

The data defaults to `.benchmark/sf1`. Run a subset with
`npm run tpch:run -- .benchmark/sf1 5 18 21`. The runner verifies SF1 table
row counts, then compares the output column names and rows with DuckDB. It
exits with an error status if a comparison fails. See the
[reference comparison rules][result-checks] for exact and floating-point values.

[result-checks]: compatibility.md#verify-results-with-reference-engines

### Compare with Spark on the same snapshots

Use `spark-submit` with the Apache Iceberg runtime JAR for your Spark version.
Run each engine separately on the same machine. Both runners use the table
metadata locations in `iceberg.json`. They time each query from execution
until all result rows are collected. The JSON reports include each sample, the
median time for each query, and the sum of those medians.

```sh
npm run tpch:run -- .benchmark/sf1 --warmup 1 --repeat 3 \
  --report .benchmark/iceberg-sql.json

spark-submit --master 'local[*]' --jars "$ICEBERG_SPARK_RUNTIME_JAR" \
  --conf spark.ui.enabled=false --conf spark.sql.session.timeZone=UTC \
  --conf spark.sql.shuffle.partitions=40 \
  benchmarks/tpch/run-spark.py .benchmark/sf1 --warmup 1 --repeat 3 \
  --report .benchmark/spark.json

node benchmarks/tpch/compare.ts .benchmark/iceberg-sql.json \
  .benchmark/spark.json
```

Add `--per-query` to check whether Iceberg SQL has a faster median and slowest
measured run for every query. The comparison reports time in seconds.

Spark runs the same 22 queries and compares each result with the DuckDB data.
For Q22, its runner uses Spark's three-argument form of `SUBSTRING`. When
checking averages and division, it follows the decimal scale declared by
Spark.
[Spark Iceberg setup](https://iceberg.apache.org/spark-quickstart/)

The [20 Iceberg SQL workloads](../benchmarks/sql-workloads/README.md) use the
same SF1 tables to compare with Spark's SQL engine for Java.

## Run the TPC-DS SF1 release suite

Use Node.js 24, DuckDB 2.0 with the `tpcds` extension, and
`iceberg-typescript`. The suite registers 24 SF1 tables and compares 50
queries with DuckDB. It checks the number of columns and compares rows in
order, by column position. It changes quoted column aliases to backticks and
uses the same [reference comparison rules][result-checks] as TPC-H.

```sh
npm run tpcds:prepare
npm run tpcds:register
npm run tpcds:run
```

The data defaults to `.benchmark/tpcds-sf1`. Set `DUCKDB_BIN` if the DuckDB
program is outside `PATH`. Set `DUCKDB_TPCDS_EXTENSION` to load a signed
extension file from disk. Set `ICEBERG_TABLE_MODULE` to use a built
`iceberg-typescript` checkout. To run selected queries, pass their IDs after
the data path to both `prepare` and `run`.

### Check Spark ANSI results

Use Spark 4.1.3 with its matching Apache Iceberg runtime JAR. Generate expected
results from the registered snapshots with Spark. The comparison checks the
declared result types and values. It allows a tolerance for floating-point
values and compares integers and decimals exactly.

```sh
node benchmarks/common/spark-manifest.ts \
  .benchmark/tpcds-sf1 .benchmark/manifest.json
spark-submit --master 'local[*]' --jars "$ICEBERG_SPARK_RUNTIME_JAR" \
  --conf spark.ui.enabled=false \
  benchmarks/common/spark-reference.py \
  .benchmark/manifest.json .benchmark/reference.json
node benchmarks/common/compare-spark.ts .benchmark/reference.json
```

Use `.benchmark/sf1` for TPC-H, or the Iceberg workload's `bundle.json` for the
smaller workload suite. Each manifest lists any SQL rewrites beside the query
they change. The test data in `test/data` also uses Spark 4.1.3. To rebuild
it, run `spark-submit --master 'local[2]'` with
`benchmarks/common/spark-reference.py`, `test/data/spark-ansi-cases.json`, and
`test/data/spark-ansi-reference.json`.

## Retail operations workloads

Run 100 generated analytics queries over retail data. DuckDB supplies the
expected results, and Spark provides the timing comparison. The query seed is
saved with the bundle so you can recreate the same set of queries.

Follow the [retail operations guide](../benchmarks/commerce-workloads/README.md)
to prepare the data, generate a bundle, and compare both engines.
