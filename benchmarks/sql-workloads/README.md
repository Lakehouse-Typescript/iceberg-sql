# Iceberg SQL workloads

Compare how two engines run the same 20 analytics queries. The queries read
eight Iceberg tables made from TPC-H data at scale factor 1 (SF1). Find the
SQL files in `benchmarks/sql-workloads/queries`.

The queries cover counts, selective scans, top-N, exact aggregates, distinct
counts, rollups, joins, subqueries, windows, and set operations.

On this page

- [Check results in CI](#check-results-in-ci)
- [Prepare the data](#prepare)
- [Compare performance](#compare)

## Check results in CI

`npm run test:package` runs these 20 queries from the installed package. It
uses a small in-memory dataset and compares columns and ordered rows with
saved DuckDB results. Use the SF1 runs below to measure performance on
Iceberg files.

If you change a query or the small dataset, create new expected results with
DuckDB 1.4.4 in a Python virtual environment.

```sh
python -m pip install duckdb==1.4.4
python benchmarks/sql-workloads/prepare.py --smoke \
  benchmarks/sql-workloads/smoke-reference.json
npm run test:package
```

## Prepare

Prepare and register a
[TPC-H SF1 dataset](../../docs/benchmarks.md#run-tpc-h-at-scale-factor-1).
Use Node.js 24, a built `iceberg-typescript` package, Python with DuckDB 2.0,
and JDK 21 with Spark 4.1. Set `SPARK_HOME` to your Spark folder and
`ICEBERG_SPARK_RUNTIME_JAR` to the Iceberg runtime JAR for that Spark version.
[Apache Iceberg Spark setup](https://iceberg.apache.org/spark-quickstart/)

To use another `iceberg-typescript` checkout, set `ICEBERG_TABLE_MODULE` to
its built table entry point.

```sh
run_dir=.benchmark/sql-workloads
mkdir -p "$run_dir/classes"
python3 benchmarks/sql-workloads/prepare.py .benchmark/sf1 \
  "$run_dir/bundle.json"

javac -proc:none -cp "$SPARK_HOME/jars/*:$ICEBERG_SPARK_RUNTIME_JAR" \
  -d "$run_dir/classes" benchmarks/sql-workloads/SparkWorkloads.java
jar --create --file "$run_dir/spark-workloads.jar" -C "$run_dir/classes" .
```

Add `--seed 20261129` to the prepare command to create the same variation of
the 20 queries each time. The seed changes date windows, lookup keys, and a
shipping-mode selection. Full-table aggregates keep their original SQL. The
bundle saves the seed and the exact queries.

The bundle contains the SQL, Iceberg metadata paths and hashes, and ordered
DuckDB results. Both engines check the metadata when they start and compare
each query result after it runs. They check integers, decimals, dates, text,
nulls, column names, and row order exactly.

Iceberg SQL uses row counts and approximate counts of unique values from table
registration to plan scans and joins. Spark plans queries from the Iceberg
tables it opens.

## Compare

Choose the same CPUs for both engines. This example uses six CPUs and six
Spark workers. Run the engines one after the other, then reverse their order
and repeat to check for run-order effects.

```sh
cpus=0,2,4,6,8,10

taskset -c "$cpus" "$SPARK_HOME/bin/spark-submit" \
  --master 'local[6]' --driver-memory 4g --jars "$ICEBERG_SPARK_RUNTIME_JAR" \
  --conf spark.ui.enabled=false --conf spark.sql.session.timeZone=UTC \
  --conf spark.sql.shuffle.partitions=24 --class SparkWorkloads \
  "$run_dir/spark-workloads.jar" "$run_dir/bundle.json" \
  "$run_dir/spark.json" 2 5

taskset -c "$cpus" node benchmarks/sql-workloads/run.ts "$run_dir/bundle.json" \
  --warmup 2 --repeat 5 --report "$run_dir/iceberg-sql.json"

node benchmarks/sql-workloads/compare.ts \
  "$run_dir/iceberg-sql.json" "$run_dir/spark.json"
```

Each runner times a query from submission until all rows are collected in
that engine. The benchmark runs two warmups, then measures five rounds and
rotates query order. Both engines can use the filesystem cache. Data loading,
session startup, and result checks happen outside the timed part. Spark
collects rows with `Dataset.collectAsList()`. The comparison requires Iceberg
SQL to have a lower median time for every query. It also reports p95 (95th
percentile), the sum of median times, and the geometric mean speedup (one
summary across all queries).

On a shared Linux machine, set `BENCH_MAX_BACKGROUND_CORES=0.5` for both
engines. They then retry a sample when other processes use more than half of
the selected CPUs. Reports show the threshold and the number of retries for
each query.

For paired trials, create a new directory with `mktemp -d` and set its path
as `BENCH_PAIR_DIR` in both terminals. Run both commands with the same query
IDs and number of rounds. They measure one query at a time and alternate which
engine runs first. If either sample exceeds the background CPU threshold,
they repeat the pair. Pass `--paired-speedup` to compare the median speedup
for each query pair. This keeps nearby measurements together if machine speed
changes. The report also shows each engine's median time.

The comparison normally enforces the per-query speed target. Pass
`--report-only` to present Spark-relative speed and RSS results as
characterization data while keeping report validation and workload errors
active. If you also set a baseline threshold, the comparison enforces it.

To gate a candidate against a saved Iceberg SQL report, pass
`--baseline <report.json> --minimum-baseline-speedup 0.95`. The ratio compares
the baseline median with the candidate median, so `0.95` allows median timing
within about five percent of the baseline. The isolated runner accepts both
options too.

Pass query IDs such as `05 09 15` after the usual arguments to run selected
queries. Add `--allow-subset --expected-workloads 3` to the comparison command
to compare reports that keep those selected IDs. Use `--engine <path>` to run
a saved build, or `--baseline <report.json>` to compare it with Spark. Pass
`--analyze` to collect a query plan in a separate run.

### Compare runtime and peak memory per workload

On Linux, run each engine in a new process for every query and measure it with
GNU `time`. The harness alternates which engine runs first, uses the same CPU
set, and saves the logs and reports in the output directory. To measure the
first query in each fresh engine process, use `--warmup 0 --repeat 1`. This
captures process startup and first-query behavior; Linux filesystem cache is
shared across those processes, so record host cache conditions with the report.

```sh
npm run build
python3 benchmarks/sql-workloads/compare-isolated.py \
  "$run_dir/bundle.json" "$run_dir/spark-workloads.jar" \
  "$run_dir/isolated" --cpus "$cpus" --engine dist/index.js
```

Peak resident memory (RSS, the memory a process keeps in RAM) includes the
runtime, data setup, warmups, query runs, and result checks in each process.
The comparison requires Iceberg SQL
to have both a lower median time and lower peak memory for every query. Use
`--reverse` and a second output directory to run the engines in the opposite
order.

## Check disk-backed grouping

This generated workload checks every group and its aggregate values while
streaming the results. It reports elapsed time and peak process RSS.

```sh
node --experimental-strip-types --max-old-space-size=256 \
  benchmarks/sql-workloads/aggregate-spill.ts 800000
```

The argument sets the number of groups. Each group receives two rows. The
workload uses a 64 MiB estimated working-memory budget and a 2 GiB temporary
database limit.


## Check disk-backed joins

This workload joins two generated inputs and checks every returned key and
value. It reports elapsed time and peak process RSS.

```sh
node --experimental-strip-types --max-old-space-size=256 \
  benchmarks/sql-workloads/join-spill.ts 800000
```

The argument sets the number of distinct keys on each side. The workload uses
a 64 MiB estimated working-memory budget and a 2 GiB temporary database limit.
