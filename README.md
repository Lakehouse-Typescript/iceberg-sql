# iceberg-sql

Run SQL from TypeScript or JavaScript. Query data held in your app, or read
Apache Iceberg tables. A snapshot is a saved table version after a change is
committed. Query the current version or an older one.

## Quickstart

Use Node.js 22.15.0 or later. Install [iceberg-sql from npm](
https://www.npmjs.com/package/iceberg-sql
).

```sh
npm install iceberg-sql
```

Save the code below as `example.mjs`. In the query, `$1` is a placeholder.
The code gives it the value `2`, then counts events with ID 2 or higher in each
category.

```js
import { SqlSession, memoryTable } from 'iceberg-sql';

const session = new SqlSession().register(
  'events',
  memoryTable(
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
in `1n` marks the value as a JavaScript `bigint`, which keeps large integers
exact.

```text
[ [ 'purchase', 1n ], [ 'view', 1n ] ]
```

## Connect an Iceberg table

Install both packages. Check the [compatibility guide](docs/compatibility.md)
for Iceberg versions and setups tested with these packages.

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

See the [API guide][iceberg-api] to find tables by name through a catalog,
query older snapshots, or write to a table.

To query a REST catalog from a browser, use the browser storage adapter from
`iceberg-typescript` with `SqlSession`. See the
[browser SQL guide][doc].

## Documentation

- Learn how to run queries, read results a row at a time, and set query limits.
  See the [API guide](docs/api.md).
- Check supported runtimes and catalogs, or adapt a query from Spark or DuckDB.
  See [Compatibility](docs/compatibility.md).
- Try examples for reports, older table versions, and writes. See
  [Iceberg workflows](docs/iceberg-workflows.md).
- Check the installed package and read the same tables with Java. See
  [Package checks](docs/package-interop.md).

## Development

In a local copy of the repository, run `npm ci` to install dependencies and
`npm test` to run the tests. Run `npm pack` to make a package file. Run
`npm run lint` and `npm run lint:types` to check the code and types. The
[benchmark guide](docs/benchmarks.md) shows how to measure browser and SQL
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

## License

[Apache License 2.0](LICENSE)

[iceberg-api]: docs/api.md#work-with-iceberg
[doc]: https://github.com/Lakehouse-Typescript/iceberg-typescript/tree/main/docs
