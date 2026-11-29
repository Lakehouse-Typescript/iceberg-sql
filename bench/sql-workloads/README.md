# Iceberg SQL workloads

Compare how two engines run the same 20 analytics queries. The queries use
eight Iceberg tables with TPC-H data at scale factor 1 (SF1). You can find
the SQL files in `bench/sql-workloads/queries`.

The queries cover counts, selective scans, top-N, exact aggregates, distinct
counts, rollups, joins, subqueries, windows, and set operations.

On this page

- [Check results in CI](#check-results-in-ci)
- [Prepare the data](#prepare)
- [Compare performance](#compare)

## Check results in CI

`npm run test:package` runs the same 20 queries from the installed tarball
against a compact fixture and checked-in DuckDB results. The fixture uses
in-memory SQL data and the check compares columns and ordered rows. Use the
SF1 runs below to measure performance on Iceberg files.

After changing a query or the compact fixture, regenerate the reference with
DuckDB 1.4.4 in a Python virtual environment.

```sh
python -m pip install duckdb==1.4.4
python bench/sql-workloads/prepare.py --smoke \
  bench/sql-workloads/smoke-reference.json
npm run test:package
```

## Prepare

Prepare and register a
[TPC-H SF1 fixture](../../docs/benchmarks.md#run-tpc-h-at-scale-factor-1).
Use Node.js 24, a built `iceberg-typescript` package, Python with DuckDB 2.0,
and JDK 21 with a Spark 4.1 distribution. Set `SPARK_HOME` to the Spark
distribution and `ICEBERG_SPARK_RUNTIME_JAR` to the matching Iceberg Spark
runtime JAR.
[Apache Iceberg Spark setup](https://iceberg.apache.org/spark-quickstart/)

To benchmark another reader checkout, set `ICEBERG_TABLE_MODULE` to its built
table entry point.

```sh
run_dir=.benchmark/sql-workloads
mkdir -p "$run_dir/classes"
python3 bench/sql-workloads/prepare.py .benchmark/sf1 "$run_dir/bundle.json"

javac -proc:none -cp "$SPARK_HOME/jars/*:$ICEBERG_SPARK_RUNTIME_JAR" \
  -d "$run_dir/classes" bench/sql-workloads/SparkWorkloads.java
jar --create --file "$run_dir/spark-workloads.jar" -C "$run_dir/classes" .
```

Add `--seed 20261129` to the preparation command to generate a reproducible
variation of the 20 workloads. The seed varies date windows, point lookup
keys, and a shipping-mode selection. Full-table aggregates keep
their original SQL. The bundle stores the seed and exact queries.

The bundle contains the exact SQL, the Iceberg metadata paths and hashes, and
ordered DuckDB results. Both runners verify metadata at startup and every
query result after collection. Integers, decimals, dates, text, nulls, column
names, and row order are checked exactly.

Iceberg SQL uses the row counts and approximate distinct-value statistics from
fixture registration to plan scans and joins. Spark plans from the Iceberg
tables it opens.

## Compare

Choose the same available CPU set for both engines. This example uses six CPU
IDs and six Spark workers. Run the engines sequentially, then repeat in
reverse order to check for effects from run order.

```sh
cpus=0,2,4,6,8,10

taskset -c "$cpus" "$SPARK_HOME/bin/spark-submit" \
  --master 'local[6]' --driver-memory 4g --jars "$ICEBERG_SPARK_RUNTIME_JAR" \
  --conf spark.ui.enabled=false --conf spark.sql.session.timeZone=UTC \
  --conf spark.sql.shuffle.partitions=24 --class SparkWorkloads \
  "$run_dir/spark-workloads.jar" "$run_dir/bundle.json" \
  "$run_dir/spark.json" 2 5

taskset -c "$cpus" node bench/sql-workloads/run.ts "$run_dir/bundle.json" \
  --warmup 2 --repeat 5 --report "$run_dir/iceberg-sql.json"

node bench/sql-workloads/compare.ts \
  "$run_dir/iceberg-sql.json" "$run_dir/spark.json"
```

Each runner measures from SQL submission through full row collection in its
native runtime. The timed rounds run after two warmups, in the same rotating
order, with the filesystem cache available to both engines. Fixture loading,
session startup, and result verification run outside the timed section. Spark
uses `Dataset.collectAsList()`. The comparator requires a strictly faster
median on every workload and reports p95, the sum of medians, and the
geometric mean speedup.

On a shared Linux machine, set `BENCH_MAX_BACKGROUND_CORES=0.5` for both
runners to retry samples when competing CPU use on the selected cores exceeds
the threshold. Reports record the threshold and the number of retried samples
per query.

For paired trials, create a fresh directory with `mktemp -d` and export its
path as `BENCH_PAIR_DIR` in both terminals. Start both commands with the same
workload selection and round counts. The two processes time one query at a
time, alternate which engine runs first for each workload, and retry the pair
when either sample crosses the background CPU threshold.
Pass `--paired-speedup` to compare the median of the per-pair speedups for
each workload. This keeps adjacent observations together when the machine's
speed changes between rounds. The report also displays each engine's median.

Pass workload IDs such as `05 09 15` after the regular arguments to focus
either runner. Pass `--engine /path/to/index.js` to the Node runner to use a
saved build, and `--baseline /path/to/report.json` to the comparator to show
its impact alongside Spark. Pass `--analyze` to the Node runner to collect an
execution plan in a separate pass.

### Compare runtime and peak memory per workload

On Linux, run both engines in fresh processes for each query using GNU
`time`. The harness alternates engine order, uses the same CPU affinity,
and retains the individual logs and reports in the output directory.

```sh
npm run build
python3 bench/sql-workloads/compare-isolated.py \
  "$run_dir/bundle.json" "$run_dir/spark-workloads.jar" \
  "$run_dir/isolated" --cpus "$cpus" --engine dist/index.js
```

Peak RSS includes the runtime, fixture setup, warmups, query samples, and
result verification in each process. The comparator requires both a
strictly faster median and strictly lower peak RSS for every workload.
Use `--reverse` and a second output directory to repeat with reversed
engine order.
