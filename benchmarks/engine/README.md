# Local SQL execution comparison

Build sibling checkouts of `iceberg-sql`, `spark-sql` and `iceberg-typescript`
with `npm run build` in each. Run from the Iceberg SQL project root.

```sh
ROWS=100000 node benchmarks/engine/run.mjs
```

The runner starts a fresh Node process per SQL engine with the Node compile
cache disabled. Set `PROJECTS` to the parent of the three checkouts to choose a
different workspace. Pass `iceberg-sql` or `spark-sql` as the first argument to
run a single engine.

Each JSON line includes import and first-query times, two equivalent range
inserts, an analyzed aggregation, SQL and native predicate deletes on separate
tables, and process memory. Iceberg SQL also runs a third insert and DELETE
with counting disabled. Each delete keeps the upper half of the range. The
runner opens the committed results and checks row count, IDs and bucket values.

Times are milliseconds. RSS and heap samples are bytes at phase completion.
Peak RSS is KiB over the whole process. Run several times and vary engine
order to assess cache and machine-load effects. The first insert includes
initialization and later writes benefit from warmed modules. SQL DELETE
includes planning and may include affected-row counting. These are local
end-to-end measurements with temporary storage.

## Remote partition checks

Build the sibling Spark runtime and both SQL engines, then run
`node benchmarks/engine/remote.mjs`. The check starts two local worker servers,
registers an eight-partition RDD with each frontend and checks counts, stable
top-N paging and a filtered scan. It verifies the number of rows received by
each SQL frontend separately from the worker task counts.

## Paired DELETE benchmark

Run locally after building the three sibling packages.

```sh
node benchmarks/engine/delete.mjs iceberg-sql
CHUNKS=3 node benchmarks/engine/delete.mjs iceberg-sql
ROWS=100000 PAIRS=4 DELETE_MODE=merge-on-read \
  node benchmarks/engine/delete.mjs spark-sql
```

The benchmark creates a range of one million IDs by default. Each operation
starts with fresh table metadata and references the same immutable seed files.
`CHUNKS` sets the number of range inserts. Three inserts put the midpoint
inside the middle file, so copy-on-write can remove a whole file, rewrite
part of a file, and retain the rest. The JSON reports the actual file count.

One warmup pair precedes an even number of measured pairs (default four).
Execution order alternates. Each timer covers the delete through commit,
including SQL planning for the SQL path. Table setup and validation run
outside the timer. After each operation the runner reopens the table and
checks every remaining ID and bucket. It checks native predicate delegation,
the absence of SQL pre-counts and row scans, Iceberg SQL affected-row counts,
and equivalent snapshot change counts.

Standard error shows SQL then native milliseconds. Standard output contains
one JSON record with raw timings, native write stages, snapshot summaries,
and the median of the paired SQL/native ratios. `withinTarget` indicates a
median ratio of at most 1.20. The ratio is diagnostic and can vary with
machine load. Stage timings can overlap. Snapshot record counts describe
file changes, while `matched` counts the logical rows removed.

## MERGE qualification

Run one or more cases by letter. The default runs A through H in order.
Use a local temporary directory with room for the target files and source
index. The SQL working-memory budget is 256 MiB. Peak RSS includes the
storage engine, runtime, verification buffers and earlier cases in the same
process. Run one letter per process for independent memory measurements.

```sh
SMOKE=1 node benchmarks/engine/merge.mjs A B C G
node benchmarks/engine/merge.mjs A B
node benchmarks/engine/merge.mjs C
node benchmarks/engine/merge.mjs D E F G H
```

| Case | Full workload | Verification |
| --- | --- | --- |
| A | 1M target, 10 point changes | 5 updates, 5 inserts |
| B | 1M target, 10K seeded random updates | Every target file replaced |
| C | 10M target, 1M CDC changes | 700K updates, 200K inserts, 100K deletes |
| D | 2,000 changes, 201 partitions | 1,800 in one and one in each other |
| E | Two updates for one key | Cardinality error, original snapshot |
| F | Two writers update one key | Conflict and retry on fresh state |
| G | Five passes over 11K changes | Stable results after the first commit |
| H | Schema and partition changes | Field ID, wide integer and null defaults |

Case D uses identity partitions. In case F the second writer commits during
the first writer’s commit. The check covers both increments and snapshot
ancestry. Case G applies versioned changes to 100K rows and checks snapshot
IDs, file counts and row values. Case H renames a field, widens an integer,
adds a nullable column and changes the partition spec. Its check includes a
value above the 32-bit range.

The runner writes one JSON record per successful case. Each timed MERGE
includes SQL planning through commit. Validation reopens the table and checks
every key, revision and partition value. Case G reports scan and aggregate
query times on each replay. The revision guard applies updates only to newer
versions and excludes delete events from inserts. The concurrency case
uses two SQL writers and an explicit retry after the conflict.

`SMOKE=1` reduces A, B, C and G for development. D, E, F and H retain their
full shape. The default engine is `iceberg-sql`. Set `ENGINE=spark-sql` to
exercise the sibling frontend against the same cases.

### Compare two MERGE builds

Use a separate built copy of the SQL package as the baseline. The path
points to the directory containing its `dist` folder. Both builds use the
same native table library and the same ten immutable input files.

```sh
MERGE_BASELINE=/path/to/baseline ROWS=200000 PAIRS=4 \
  node benchmarks/engine/merge.mjs C
```

The comparison keeps case C's change proportions. The default 200,000
target rows and 20,000 changes exercise the disk index. Use `ROWS=10000000`
for the full CDC workload. Choose a multiple of 100 and an even number of
measured pairs. Each run uses a dedicated scratch directory and checks that
the source index spilled. Use Node.js on Linux for the filesystem watcher.

The runner excludes one warmup pair, alternates execution order, and
reports the median current-to-baseline ratios for elapsed and process CPU
time. A ratio below 1 favors the current build. CPU time includes the
session setup and work on helper threads. Elapsed time covers SQL execution
through commit. Both exclude target setup and result verification. Each
sample includes the committed file changes and a separate verification
scan time. The benchmark checks every surviving row, verifies the number
of output rows, and compares added and removed file counts within each pair.

## Fresh-process startup

Build the sibling Spark checkout as well, then run
`node benchmarks/engine/startup.mjs`. The runner alternates built entry points
in fresh processes with the Node compile cache disabled. It reports the median
and p95 for 30 samples per entry point. SQL samples measure session creation
and two verified `SELECT 1` queries separately. Import timing starts inside
the process. Peak RSS includes the process and any queries.

Pass any subset of `spark`, `spark-sql`, `iceberg-sql` and `thrift` to select
entry points. Set `RUNS` to adjust the number of samples.

## Generated orders and direct append

```sh
ROWS=1000000 node benchmarks/engine/ingest.mjs
```

The runner starts one process each for native Iceberg append, Iceberg SQL
and Spark SQL. Pass `native`, `iceberg-sql` or `spark-sql` to run one case.
Each case creates an empty format v2 table and times generation through
commit. SQL computes a customer ID by modulo, selects one of four country
codes with CASE and multiplies the ID by 1.25 as a decimal(24,2).
The native generator produces equivalent records lazily.

Each JSON record reports elapsed milliseconds, memory snapshots in bytes
and process peak RSS in KiB through commit. Table creation and imports
precede timing. After timing, the runner reopens the table and verifies
every projected value and exactly one row per ID. The verification bitmap
uses one bit per expected ID. Run several trials for performance comparisons.

## Local Java Spark and TypeScript comparison

Use the same sibling builds as the ingestion runner. Set `JAVA_HOME` to a JDK,
`SPARK_HOME` to the extracted Spark distribution, and `ICEBERG_RUNTIME` to
the absolute path of the matching Iceberg Spark runtime jar. The Java harness
was exercised with JDK 21, Spark 4.1.4 and Iceberg 1.12.0 for Scala 2.13.
Spark binds the driver to loopback and runs with its UI disabled.

```sh
node benchmarks/engine/orders.mjs iceberg-sql > iceberg.jsonl
node benchmarks/engine/orders.mjs spark-sql > spark.jsonl
bash benchmarks/engine/run-java-orders.sh > java.jsonl
node benchmarks/engine/orders-report.mjs iceberg.jsonl spark.jsonl java.jsonl
```

Each invocation runs five trials at one million rows. Set `TRIALS` and
`ROWS` to change these settings. Use multiples of four so every country
has the same number of orders. A single process runs all trials for each
engine. Fresh format v2 tables use Snappy Parquet and an unpartitioned
schema. One table receives INSERT SELECT from range and a second receives
a native append. Java writes one million rows per native file at most.
Both tables participate in an equality join on all four fields.

Each trial deletes JP orders, restores ID 2, adds a new order and updates
ID 1. The expected final count is 750,002 at one million rows. The runner
checks aggregate totals, per-country counts and sums, join results,
changed rows and the original snapshot. The JSONL contains the raw
measurements followed by a verified summary. Capture stderr separately
to retain runtime diagnostics.

Startup runs from process launch to the ready marker. Java compilation
precedes launch. Node reports module imports separately. Operation times
cover query execution through result collection or commit. Each record
includes CPU milliseconds, heap bytes at completion and peak process RSS
in KiB through that point. File counts and bytes describe active data
files after each mutation. Snapshot counts track table history.
The first trial includes cold operation costs. The report separates it
from the remaining trials and reports the median, minimum and maximum.

### Scaling runs

The matrix runner uses a fresh output directory and records each child
result, stderr and failures. Run one profile at a time. The matched profile
uses Linux taskset for four CPUs, a 4 GiB JVM heap and a 4 GiB V8 old-space
limit. Choose four CPU IDs available on the host. The limits control
different parts of each runtime's memory. Compare measured RSS as well.

```sh
SIZES=100000,1000000 node benchmarks/engine/orders-matrix.mjs default-runs
PROFILE=matched CPUS=0,1,2,3 SIZES=100000,1000000 \
  node benchmarks/engine/orders-matrix.mjs matched-runs
node benchmarks/engine/orders-report.mjs matched-runs/*.jsonl
```

Supply larger sizes through `SIZES` up to one billion rows. The report
identifies intervals between measured sizes where the faster engine
changes for an operation. Keep machine configuration and trial counts
consistent within a report. These workloads run manually.

## Range query qualification

Run the same synthetic range queries in Spark for Java, Iceberg SQL, and
Spark SQL. The runner checks every result against exact formulas and records
query time, CPU time, peak process RSS, runtime versions, and the machine
configuration. It runs engines sequentially.

Use Linux, Node.js 24, JDK 21, and Spark 4.1 with PySpark available through
`spark-submit`. Build both SQL packages and their sibling dependencies first.

```sh
export JAVA_HOME=/path/to/jdk-21
export SPARK_HOME=/path/to/spark
ROWS=10000000 WARMUP=1 TRIALS=3 \
  node benchmarks/engine/range-qualification.mjs /path/to/new-report.json
```

`ROWS` accepts multiples of 100 up to one billion. Set `ENGINES` to a
comma-separated selection of `java,iceberg-sql,spark-sql` and
`SPARK_MASTER` to change Spark parallelism. The report path must be new.
Warmup samples are retained in the raw records and excluded from summaries.
When a report path is supplied, verified measurements are checkpointed beside
it in a `.partial.json` file. The file remains available if a run stops early
and is removed after the complete report is written.
Set `RESUME=1` with the same report path, settings, builds, and machine to
continue from verified measurements. The report records that it was resumed.
Each restarted engine begins a new process, so cumulative RSS and warmup
conditions may differ across the checkpoint boundary.

The workload covers global aggregation, filtered grouping, and top-N over
generated ranges. Timings include query execution and result collection.
Java CPU and RSS cover the Spark driver JVM. TypeScript metrics cover the
Node process. Peak RSS is cumulative within each engine process. This workload
provides a repeatable execution comparison and complements the Iceberg file
benchmarks for storage and catalog qualification.
