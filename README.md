# iceberg-sql

An embedded analytical SQL engine written in TypeScript. Register Iceberg snapshots or in-memory tables, then execute SQL in the same process. The engine pulls column batches from data sources and includes a SQL parser that preserves exact integer and decimal literals.

## Query a table

```ts
import { SqlSession, memoryTable } from 'iceberg-sql';

const session = new SqlSession().register('events', memoryTable([
  { name: 'id', type: 'integer' },
  { name: 'category', type: 'string' },
], [[1, 'view'], [2, 'purchase'], [3, 'view']]));

const result = await session.query(`
  SELECT category, count(*) AS total
  FROM events
  WHERE id >= $1
  GROUP BY category
  ORDER BY category
`, { parameters: [2] });
```

Use `stream()` to consume results incrementally and `explain()` to inspect the physical plan. Pass an `AbortSignal` to cancel a scan. For Iceberg, wrap an open `iceberg-typescript` table with `icebergSource(table, fields, options)` and register the resulting provider. The options accept a snapshot ID, ref, or point in time. The table retains its existing storage adapter in Node.js, browsers, and Cloudflare Workers.

Use `writableIcebergSource()` to enable `INSERT … VALUES` and `INSERT … SELECT` on an append-capable Iceberg table. Execute inserts with `session.execute()`. The result includes the number of rows written and the published metadata location. The [30 runnable Iceberg workflows](docs/iceberg-workflows.md) cover analytics, time travel, schema changes, deletes, REST reads, and append transactions.

## Run TPC-H at scale factor 1

Use Node.js 24 or later, DuckDB 2.0 or later with the `tpch` extension, and a built `iceberg-typescript` checkout or installed package. DuckDB generates the benchmark data and reference results. The query runner reads pinned Iceberg snapshots through `iceberg-typescript` and executes the SQL in `iceberg-sql`. [DuckDB TPC-H generator](https://duckdb.org/docs/2.0/core_extensions/tpch)

```sh
npm ci
npm run build
npm test

# Set DUCKDB_BIN if the DuckDB CLI is outside PATH.
export ICEBERG_TABLE_MODULE=/path/to/iceberg-typescript/dist/entrypoints/table.js
npm run tpch:prepare
npm run tpch:register
npm run tpch:run
```

The fixture defaults to `.benchmark/sf1`. Run a subset with `npm run tpch:run -- .benchmark/sf1 5 18 21`. The runner verifies SF1 table cardinalities, compares each query's result schema and rows against DuckDB, and exits with a failure status if any comparison fails. Integer and decimal values are compared exactly. Floating-point values are compared with a tolerance.
