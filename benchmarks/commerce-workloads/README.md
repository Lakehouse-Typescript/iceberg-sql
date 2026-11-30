# Retail operations workloads

This suite compares Iceberg SQL and Spark on analytics queries generated from
a sample retail dataset. It creates 100 queries by default. Set
`--workloads 150` to add 50 queries with six additional query shapes. Set
`--workloads 160` to add ten challenge workloads covering multi-window event
scans, high-fanout joins, promotion date joins, order history windows,
high-cardinality distinct grouping, correlated customer metrics, multi-table
anti-joins, monthly reconciliation, per-channel ranking, and four-source
rollups. The first 150 queries keep their seeded SQL, and the challenge queries
use the same reproducible seed. Each bundle stores the seed, SQL, and expected
DuckDB results. The dataset has
tables for customers, products, stores, promotions, orders, order lines,
payments, shipments, returns, inventory movements, browsing sessions,
warehouses, and support tickets.

The default dataset has 160,000 orders, 640,000 web events, 320,000 inventory
movements, 24,000 customers, and 2,400 products. Date-based data is stored in
Parquet files and partitioned by month. Repeat purchases follow an 80/20 mix:
about 20% of customers account for most repeat orders. The query generator
varies the tables, joins, grouping columns, filters, date ranges, and row
limits.
Queries include summaries by one, two, or three columns; joins; searches for
rows with no match (anti-joins); top results in each group; monthly trends;
event funnels; and unions.

## Prepare the test data

Use Python with DuckDB, Node.js 24, a built `iceberg-typescript` package, JDK
21, Spark 4.1, and its matching Iceberg runtime JAR. This suite creates its
own data, SQL, and expected results from the saved seed.

```sh
python3 -m venv .benchmark/commerce-ops-toolchain
source .benchmark/commerce-ops-toolchain/bin/activate
python -m pip install duckdb==2.1.0.dev2611161157
npm run commerce:prepare
npm run commerce:register
npm run commerce:bundle -- --query-seed 20261130 --workloads 160
```

Omit `--query-seed` to choose a new seed. The bundle records the seed, and
the generated SQL is saved under
`.benchmark/commerce-ops-v1/random-queries/seed-<query-seed>`. Pass the same
seed to generate the same queries again. Use `--workloads` to choose the suite
size.

Use `--seed`, `--orders`, `--customers`, `--products`, `--events`, and
`--movements` to create a dataset with different row counts and values. For
example:

```sh
python3 benchmarks/commerce-workloads/prepare.py \
  --directory .benchmark/commerce-ops-small --orders 40000 \
  --events 160000 --movements 80000 --seed 20261201
node benchmarks/commerce-workloads/register.ts .benchmark/commerce-ops-small
python3 benchmarks/commerce-workloads/bundle.py .benchmark/commerce-ops-small
```

The bundle stores each SQL statement, a fingerprint of the table metadata,
output columns, and ordered DuckDB results. Both engines compare columns and
rows before they record a timing. They compare integers, decimals, dates,
text, and null values exactly. They allow a relative tolerance of `1e-12` for
floating-point values.

## Compare with Spark

Set the paths to your Spark installation, then compile the shared Spark runner.
Run both engines with the same CPU set and number of rounds. The example uses
the Spark tools prepared for the SQL workload suite.

```sh
run_dir=.benchmark/commerce-ops-v1
cpus=0,2,4,6,8,10
mkdir -p "$run_dir/classes"
javac -proc:none -cp "$SPARK_HOME/jars/*:$ICEBERG_SPARK_RUNTIME_JAR" \
  -d "$run_dir/classes" benchmarks/sql-workloads/SparkWorkloads.java
jar --create --file "$run_dir/spark-workloads.jar" \
  -C "$run_dir/classes" .

taskset -c "$cpus" "$SPARK_HOME/bin/spark-submit" \
  --master 'local[6]' --driver-memory 4g --jars "$ICEBERG_SPARK_RUNTIME_JAR" \
  --conf spark.ui.enabled=false --conf spark.sql.session.timeZone=UTC \
  --conf spark.sql.shuffle.partitions=24 --class SparkWorkloads \
  "$run_dir/spark-workloads.jar" "$run_dir/bundle.json" \
  "$run_dir/spark.json" 2 5

taskset -c "$cpus" npm run commerce:run -- "$run_dir/bundle.json" \
  --warmup 2 --repeat 5 --report "$run_dir/iceberg-sql.json"

taskset -c "$cpus" npm run commerce:compare -- \
  --expected-workloads 160 --minimum-speedup 1 \
  "$run_dir/iceberg-sql.json" "$run_dir/spark.json"
```

The comparison reports median and p95 (95th percentile) time for each query,
plus one geometric-mean speedup score across all queries. Pass
`--minimum-speedup 1` to require a lower median time for every query; the
default target is 2x. Add `--paired-speedup` to use the median speedup from
paired samples. Reverse the engine order in another run to check for run-order
effects.
