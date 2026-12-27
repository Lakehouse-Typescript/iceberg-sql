# Iceberg SQL — Embedded SQL for TypeScript

Query Apache Iceberg tables and in-memory data in TypeScript or JavaScript.
Read the latest table state or select a saved snapshot to reproduce an
earlier result.

[![npm version][npm-version]][npm-package]
[![weekly downloads][npm-weekly]][npm-package]
[![license][npm-license]][license]
[![TypeScript types][npm-types]][npm-package]

Node.js 22.15.0+ · [`iceberg-sql` on npm][lh-pkg] · [Ecosystem][lh-hub]

[Quick start](#quickstart) · [Connect a table](#connect-an-iceberg-table) ·
[Features][features] · [Guides](#documentation) ·
[Development](#development) · [License](#license)

Create tables with [`iceberg-typescript`][tables] and share them through a
REST catalog with [`iceberg-catalog`][catalog].

[tables]:
https://github.com/Lakehouse-Typescript/iceberg-typescript#quickstart
[catalog]: https://github.com/Lakehouse-Typescript/iceberg-catalog#quick-start

## Quickstart

Use Node.js 22.15 or later. This example uses an in-memory table, so you can
run it before connecting a catalog. Install the package with npm:

```sh
npm install iceberg-sql
```

Save the code below as `example.mjs`. In the query, `$1` is a placeholder.
The code gives it the value `2`, then counts events with ID 2 or higher in each
category.

```js
import { SqlSession, memorySource } from 'iceberg-sql';

const session = new SqlSession().register(
  'events',
  memorySource(
    [
      { name: 'id', type: 'integer' },
      { name: 'category', type: 'string' },
    ],
    [
      [1, 'view'],
      [2, 'purchase'],
      [3, 'view'],
    ],
  ),
);

const result = await session.query(
  `
  SELECT category, count(*) AS total
  FROM events
  WHERE id >= $1
  GROUP BY category
  ORDER BY category
`,
  { parameters: [2] },
);
console.log(result.rows);
```

Run `node example.mjs`. The output shows one event in each category. The `n`
in `1n` marks a JavaScript `bigint`. Bigints keep large counts exact.

```text
[ [ 'purchase', 1n ], [ 'view', 1n ] ]
```

Change `parameters: [2]` to `parameters: [3]` and run it again. Only
`[ 'view', 1n ]` remains. The SQL stays the same because the value is bound
to `$1` at execution time.

### Read a field from JSON

Reuse `session` from the example above. Bind the document as a parameter
and select just the field the caller needs. The result is `[['東京']]`.

```js
const city = await session.query(
  "SELECT variant_get(parse_json($1), '$.city', 'string') AS city",
  { parameters: [JSON.stringify({ city: '東京', visits: 3 })] },
);
console.log(city.rows);
```

## Connect an Iceberg table

Install both packages. Check the [compatibility guide](./docs/compatibility.md)
for tested Iceberg versions and setups.

```sh
npm install iceberg-typescript iceberg-sql
```

Save this as `query-orders.mjs` to open an existing local table and count its
rows.

```js
import { LocalTable } from 'iceberg-typescript/table';
import { SqlSession, icebergSource } from 'iceberg-sql';

const table = await LocalTable.open(process.argv[2]);
const session = new SqlSession().register('orders', icebergSource(table));
console.log((await session.query('SELECT COUNT(*) FROM orders')).rows);
```

Run `node query-orders.mjs /warehouse/orders` with your table directory.

See the [API guide](./docs/api.md) to find tables by name through a catalog,
query older snapshots, or write to a table.

For TypeScript stack locations in Node, run with `node --enable-source-maps`.

To query a REST catalog from a browser, use the browser storage adapter from
`iceberg-typescript` with `SqlSession`. See its [browser SQL guide][doc].

## Read rows by column name

Use `namedRows` with `query`, `stream` or `streamBatches`. Give each column
a unique alias. Each record keeps SQL values such as `bigint`, decimals and
`null`. Choose `copy: true` on `streamBatches` to keep borrowed buffers
after advancing. Pass the same `{ signal }` to the query and `namedRows`
to stop both upstream work and iteration within a batch.

Use `namedRows(result, { columns: ['id', 'status'] })` to choose the fields
for each record. With columnar batches, the adapter reads only the selected
vectors. An empty list yields one empty object per row.

```js
import { namedRows, SqlSession } from 'iceberg-sql';

const session = new SqlSession();
const result = await session.stream("SELECT 7 AS id, 'paid' AS status");
for await (const order of namedRows(result)) {
  console.log(order.id, order.status); // 7 paid
}
```

### Read a page from another SQL engine

For a Trino query page, pass its column labels and positional values directly
to `namedRows`. This example uses the same shape with local data.

```js
const page = {
  columns: [{ name: 'id' }, { name: 'note' }],
  data: [[9007199254740993n, null]],
};
const rows = namedRows({ columns: page.columns, rows: page.data });
for await (const row of rows) {
  console.log(row.id, row.note); // 9007199254740993n null
}
```

Check each page for a query error before reading its data. Follow
`nextPage` until the query finishes.

## Stop a read early

Pass `{ signal }` to `query`, `stream`, or `streamBatches` to cancel a read
when the caller stops waiting. An already aborted signal rejects with the
caller’s reason. For a successful partial read, break out of the loop to
close the iterator. You can reuse the session for the next query.

```js
const result = await session.stream('SELECT 1 AS id UNION ALL SELECT 2 AS id');
for await (const row of result.rows) {
  console.log(row);
  break;
}
const empty = await session.query('SELECT 1 AS id WHERE 1 = 0');
console.log(empty.rows.length); // 0
```

## Choose a row budget

`session.query(sql, { maxResultRows: 100 })` raises `SqlLimitError` when
the result exceeds 100 rows. Pass the same option to `stream` or
`streamBatches` for a ceiling on the entire stream across batches. Handle
errors while iterating because earlier rows may already have reached you.

| Session `limits.maxResultRows` | `query` | `stream` and `streamBatches` |
| --- | --- | --- |
| Full access | Bounds collected rows | Pass a per-call ceiling |
| Restricted access | Bounds collected rows | Bounds total output |

When both budgets apply, the smaller one wins. Use SQL `LIMIT 100` for a
successful result containing at most 100 rows. `batchSize` controls the
size of individual batches.

## Documentation

- Learn how to run queries, read results a row at a time, and set query limits.
  See the [API guide](./docs/api.md).
- Generate the TypeScript API reference with `npm run docs:api`. The HTML
  output is saved in `api-docs/`.
- Check supported runtimes and catalogs, or adapt a query from Spark or DuckDB.
  See [Compatibility](./docs/compatibility.md).
- Try examples for reports, older table versions, and writes. See
  [Iceberg workflows](./docs/iceberg-workflows.md).
- Check the installed package and read the same tables with Java. See
  [Package checks](./docs/package-interop.md).

Choose `iceberg-sql` for embedded Iceberg queries, table maintenance and
snapshot operations. Choose `spark-sql` for Spark SQL syntax, Substrait plans
and remote Spark sessions. Both support local queries against Iceberg.

For DELETE, `writableIcebergSource(table)` uses `deleteWhereWithCount`
when available.
This reports visible matches from the successful native plan. For UPDATE
and tables with only `deleteWhere`, the adapter counts matching rows
before the write. Use
`writableIcebergSource(table, { countMutationRows: false })`
when you need commit metadata alone. This skips the counting pass and omits
`rowsAffected` from these results.

## Generate a sequence

```sql
SELECT id, id % 4 AS bucket FROM range(1000000) LIMIT 10
```

Use `range(end)` or `range(start, end, step)` in a full-access session.
The default start is zero and the default step is one. The end is exclusive.
Arguments are signed 64-bit integer literals. A negative step generates a
descending sequence. The engine generates the `BIGINT` column `id` in batches
and can stop early for a limit.

## Narrow caught errors

Import `isSqlError` from `iceberg-sql` or `iceberg-sql/errors`.
`isSqlError(error, 'TABLE_NOT_FOUND')` narrows `error.sqlCode` to
`'TABLE_NOT_FOUND'`. Pass several values to match any of them, or just `error`
to match the class.

## Development

In a local copy of the repository, run `npm ci` to install dependencies and
`npm test` to run the tests. Run `npm pack` to make a package file. Run
`npm run lint` and `npm run lint:types` to check the code and types. The
[benchmark guide][benchmark-guide] shows how to measure browser and SQL
workloads, including TPC-H and TPC-DS.

- `src/session/` runs statements and manages registered tables.
- `src/query/` runs `SELECT`, joins, aggregates, window functions, and
  subqueries.
- `src/parser/` turns SQL text into a syntax tree. `src/query-plan/` defines
  how query steps pass rows and columns to each other.
- `src/table-source/` reads rows from tables. `src/iceberg/` connects queries
  to Iceberg tables and catalogs.
- `test/unit/` groups tests by catalog, language, query, and session.
- `test/package-runtime/`, `test/workflows/`, and `test/interoperability/`
  hold the other test suites. Shared helpers and data live in `test/helpers/`
  and `test/data/`.
- `benchmarks/` groups browser, commerce, SQL, TPC-H, and TPC-DS suites.
  Reusable tools live in `benchmarks/common/`.

### Stream exact values by name

Give each selected column a unique alias. The named-row checks compare
collected and streamed results, preserve 64-bit IDs and verify that stopping
after one row closes the source.

```sh
node --experimental-strip-types --test test/unit/session/named-rows.test.ts
```

## Lakehouse TypeScript ecosystem

Open-source data infrastructure libraries for TypeScript and JavaScript.

- [iceberg-typescript][iceberg-typescript-npm] — Apache Iceberg tables.
- [delta-typescript][delta-typescript-npm] — Delta Lake tables.
- [iceberg-sql][iceberg-sql-npm] — Embedded SQL.
- [iceberg-catalog][iceberg-catalog-npm] — REST catalog and SQL server.
- [parquet-typescript][parquet-typescript-npm] — Parquet files.
- [avro-type][avro-type-npm] — Avro files and serialization.

## License

[Apache License 2.0](./LICENSE)

[features]:
https://github.com/Lakehouse-Typescript/iceberg-sql/blob/main/FEATURES.md
[npm-version]: https://img.shields.io/npm/v/iceberg-sql
[npm-weekly]: https://img.shields.io/npm/dw/iceberg-sql
[npm-license]: https://img.shields.io/npm/l/iceberg-sql
[npm-types]: https://img.shields.io/npm/types/iceberg-sql
[npm-package]: https://www.npmjs.com/package/iceberg-sql
[license]: ./LICENSE
[doc]: https://github.com/Lakehouse-Typescript/iceberg-typescript/tree/main/docs
[iceberg-typescript-npm]: https://www.npmjs.com/package/iceberg-typescript
[delta-typescript-npm]: https://www.npmjs.com/package/delta-typescript
[iceberg-sql-npm]: https://www.npmjs.com/package/iceberg-sql
[iceberg-catalog-npm]: https://www.npmjs.com/package/iceberg-catalog
[parquet-typescript-npm]: https://www.npmjs.com/package/parquet-typescript
[avro-type-npm]: https://www.npmjs.com/package/avro-type
[benchmark-guide]:
https://github.com/Lakehouse-Typescript/iceberg-sql/blob/main/docs/benchmarks.md

[lh-pkg]: https://www.npmjs.com/package/iceberg-sql
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
