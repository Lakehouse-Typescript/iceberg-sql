# Iceberg v2 browser workloads

Run 30 actions from a sample online store and analytics dashboard. Chromium
runs without opening a window.

- **Iceberg SQL** runs 15 actions on Iceberg tables.
- **Iceberg TypeScript** runs 15 actions through the packaged browser REST,
  table, and Arrow APIs.

On this page

- [Set up and run](#run)
- [See the workloads](#workloads)
- [Read the measurements](#measurement)

## Run

Build the Iceberg TypeScript checkout by running `npm run build` and
`npm run build:web`. Its development dependencies include esbuild and
Playwright. In that checkout, run `npx playwright-core install chromium` once,
or set `ICEBERG_CHROMIUM` to the browser program you want to use.

Run the following in the Iceberg SQL repository with Node.js 24 or later.

```sh
node benchmarks/browser/run.mjs --list
node benchmarks/browser/run.mjs --reader ../iceberg-typescript \
  --save-build .benchmark/browser/baseline \
  --report .benchmark/browser/baseline.json
```

After rebuilding Iceberg TypeScript or editing Iceberg SQL, compare it with
the saved JavaScript bundles.

```sh
node benchmarks/browser/run.mjs --reader ../iceberg-typescript \
  --baseline .benchmark/browser/baseline \
  --report .benchmark/browser/comparison.json
```

Use `--cases ts-wide-export,sql-deep-page` to compare selected actions. To
compare only Iceberg TypeScript, set `--sql-build` to `sql.js` in the saved
build folder. Use `--reader-dist` and `--sql-entry` to choose other compiled
reader or SQL files. `--latency 0` removes the added network delay. By default,
the benchmark adds 8 ms to each HTTP request. It runs 21 samples after 3
warmups unless you change `--samples` or `--warmups`.

## Workloads

| Iceberg SQL | Iceberg TypeScript |
| --- | --- |
| Event grid preview | Catalog connect and open a table |
| Event lookup from a support ticket | Plan 40 daily manifests (file lists) |
| Table header count | Plan one selected day |
| Daily distinct purchasing accounts | Replan eight successive day selections |
| Daily gross sales chart | Live snapshot row count |
| Top 50 purchases | Selective count across 137 events |
| Deep offset in the purchase audit grid | First event in a detail inspector |
| Revenue by customer segment | Narrow full-table export |
| Events without matching customers | Wide export with nullable nested data |
| Daily sales pivot with grand total | Arrow batches for a two-day chart |
| Latest purchase per customer | Scan with v2 position deletes |
| Trailing three-day gross sales | Scan with equality deletes and reinsertion |
| Historical sales report | Export a day from a historical snapshot |
| Iceberg file and record count audit | Append one event from a form |
| Insert three manually entered records | Append a batch of offline events |

## Measurement

The test data has 98,304 events in 12 day partitions and 4,096 customer
accounts. It also has separate tables for planning from manifests (lists of
data files) and for row deletes.
Chromium contacts the catalog and storage through a separate local address.
The setup uses cross-origin resource sharing (CORS) and real HTTP byte-range
requests. The JSON report records the Chromium version, build hashes, median
and p95 (95th percentile) times, and request counts and payload sizes for each
trial. The comparison alternates which build runs first.

On Linux, add `taskset -c` and a CPU list before the benchmark command to keep
the browser and test server on the same CPUs.

The two preview cases measure the time to return the requested rows. Other
cases measure the full action through result collection or commit. If an
action starts with an open table, the benchmark opens it before timing begins.
Each trial checks a digest against expected values. Write trials use fresh
tables and read them again to check the committed rows.
