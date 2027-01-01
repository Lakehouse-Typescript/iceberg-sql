# SQL queries, streaming and resource budgets

[Project overview](README.md) · [Quick start](README.md#quickstart) · [Features](FEATURES.md)

- [Read a field from JSON](#read-a-field-from-json)
- [Connect an Iceberg table](#connect-an-iceberg-table)
- [Read rows by column name](#read-rows-by-column-name)
- [Stop a read early](#stop-a-read-early)
- [Choose a row budget](#choose-a-row-budget)
- [Documentation](#documentation)
- [Generate a sequence](#generate-a-sequence)
- [Narrow caught errors](#narrow-caught-errors)
- [Development](#development)

## Read a field from JSON

Reuse `session` from the [quickstart](README.md#quickstart).
Bind the document as a parameter and select the field the caller needs.
The result is `[['東京']]`.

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
for each record. TypeScript infers the labels from an inline list or a tuple
declared with `as const`. With columnar batches, the adapter reads only the
selected vectors. An empty list yields one empty object per row.

For typed adapters, keep both the labels and cells as tuples. A source
with `columns: [{ name: 'id' }, { name: 'status' }] as const` and rows of
type `readonly [bigint, string | null]` yields `id: bigint` and
`status: string | null`. Use `NamedRowOf<typeof source>` to share that
record type. For labels discovered at runtime, check for `undefined` or
pass a fixed selection to have `namedRows` validate the labels up front.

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

Use `scalar()` for a single value and `preview()` to check whether a result
contains more rows than you want to display.

```js
const count = await session.scalar('SELECT COUNT(*) FROM (VALUES (1), (2)) t');
const page = await session.preview('SELECT 1 AS id UNION ALL SELECT 2 AS id', {
  limit: 1,
});
console.log(count, page.rows, page.truncated); // 2n, [[1]], true
```

## Choose a row budget

`session.query(sql, { maxResultRows: 100 })` raises `SqlLimitError` when
the result exceeds 100 rows. Pass the same option to `stream` or
`streamBatches` for a ceiling on the entire stream across batches. Handle
errors while iterating because earlier rows may already have reached you.

| Session setting | Applies to |
| --- | --- |
| `maxResultRows` | All reads, including streaming and analysis |
| `maxCollectedRows` | Rows kept by `query()` and `preview()` |
| `maxScannedRows` | Rows read from providers before filtering |

Use `maxCollectedRows` for a smaller in-memory preview budget while
streaming larger exports. Both access modes use the smallest applicable
ceiling. Inspect `session.limits.effective` for the session defaults and
overrides. SQL `LIMIT 100` returns a page of at most 100 rows. `batchSize`
controls the size of individual batches.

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

[doc]: https://github.com/Lakehouse-Typescript/iceberg-typescript/tree/main/docs

[benchmark-guide]:
https://github.com/Lakehouse-Typescript/iceberg-sql/blob/main/docs/benchmarks.md
