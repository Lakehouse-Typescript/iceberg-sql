# Iceberg v2 browser workloads

Run 30 actions from a sample online store and analytics dashboard. The
benchmark runs Chromium without a window.

- **Iceberg SQL** runs 15 actions on Iceberg tables.
- **Iceberg TypeScript** runs 15 actions through the packaged browser REST,
  table, and Arrow APIs.

On this page

- [Set up and run](#run)
- [See the workloads](#workloads)
- [Read the measurements](#measurement)

## Run

Build the Iceberg TypeScript checkout with `npm run build` and
`npm run build:web`. Its development dependencies supply esbuild and
Playwright. From that checkout, run `npx playwright-core install chromium`
once or set `ICEBERG_CHROMIUM` to the executable to use.

Run the following in the Iceberg SQL repository with Node.js 24 or later.

```sh
node bench/browser/run.mjs --list
node bench/browser/run.mjs --reader ../iceberg-typescript \
  --save-build .benchmark/browser/baseline \
  --report .benchmark/browser/baseline.json
```

After rebuilding Iceberg TypeScript or editing Iceberg SQL, run a paired
comparison against the saved JavaScript bundles.

```sh
node bench/browser/run.mjs --reader ../iceberg-typescript \
  --baseline .benchmark/browser/baseline \
  --report .benchmark/browser/comparison.json
```

Use `--cases ts-wide-export,sql-deep-page` for a focused comparison. For a
TypeScript-only comparison, set `--sql-build` to `sql.js` in the saved build
folder. `--reader-dist` and `--sql-entry` select alternate compiled reader
and SQL inputs. `--latency 0` uses loopback latency. The default adds 8 ms per
HTTP request. `--samples` and `--warmups` default to 21 and 3.

## Workloads

| Iceberg SQL | Iceberg TypeScript |
| --- | --- |
| Event grid preview | Catalog connect and open a table |
| Event lookup from a support ticket | Plan across 40 daily manifests |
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

The fixture contains 98,304 events across 12 day partitions, 4,096 customer
accounts, and separate tables for manifest planning and row deletes. Chromium
accesses catalog and storage on a separate loopback origin with CORS and real
HTTP byte ranges. The JSON report records the Chromium version, build hashes,
median, p95, and per-trial request counts and payload bytes. The paired runner
alternates build order from one trial to the next.
On Linux, prefix a benchmark run with `taskset -c` and a CPU list to keep the
browser and fixture server on a fixed set of CPUs.

The two preview cases time delivery of the requested rows. The other cases
time the entire action through result collection or commit. Table handles are
opened before timing where the action starts with a table already open. Each
trial checks a digest against independent expected values. Write trials use
fresh tables and verify the committed rows by reopening the table.
