# iceberg-sql

Run SQL from TypeScript or JavaScript. You can query data in memory or read
Apache Iceberg tables. An Iceberg snapshot is the state of a table after a
commit. You can query the current snapshot or an older one.

## Quickstart

Use Node.js 22.15.0 or later. Install [iceberg-sql from npm](
https://www.npmjs.com/package/iceberg-sql
).

```sh
npm install iceberg-sql
```

Save the code below as `example.mjs`. The query passes `2` as the value for
`$1`. It counts events with ID 2 or higher in each category.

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
in `1n` marks the count as a JavaScript `bigint` value.

```text
[ [ 'purchase', 1n ], [ 'view', 1n ] ]
```

## Connect an Iceberg table

Install a compatible version of Iceberg TypeScript with Iceberg SQL.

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

For browser queries through a REST catalog, use the `iceberg-typescript`
browser storage adapter with `SqlSession`. In the
[iceberg-typescript repository][typescript-repo], open
`docs/configuration.md` and the "Query a browser table with SQL" section.

## Documentation

- Run queries, stream results, and set session limits. [API guide](docs/api.md)
- Adapt SQL queries and check supported runtimes and catalogs.
  [Compatibility](docs/compatibility.md)
- Run examples for analytics, snapshots, and writes.
  [Iceberg workflows](docs/iceberg-workflows.md)
- Verify installed packages and exchange tables with Java.
  [Package interoperability](docs/package-interop.md)

## Development

In a local repository copy, run `npm ci` and `npm test`. Run `npm pack` to
build a release archive. Run `npm run lint` and `npm run lint:types` for the
checks used in CI. See the [benchmark guide](docs/benchmarks.md) for browser,
retail operations, TPC-H, and TPC-DS workloads.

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
[typescript-repo]: https://github.com/Lakehouse-Typescript/iceberg-typescript
