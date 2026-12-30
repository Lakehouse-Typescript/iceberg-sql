# Iceberg SQL

Run SQL against Apache Iceberg tables or in-memory data in a TypeScript or
JavaScript application. Stream the results or use a specific snapshot to
reproduce a report.

Node.js 22.15+ · [`iceberg-sql` on npm][npm-package] ·
[Quick start](#quickstart) · [Next step](#read-a-newer-snapshot) ·
[Features][features] · [Guide][guide] ·
[Ecosystem][ecosystem] · [Apache 2.0](LICENSE)

## Quickstart

```sh
npm install iceberg-sql
```

Save this as `example.mjs`. It puts three events in an in-memory table and
counts them by category. The parameter `$1` sets the lowest ID to include.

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

Run `node example.mjs`. Starting at ID `2` leaves one purchase and one view.
The `n` suffix on each count means it’s a JavaScript `bigint`.

```text
[ [ 'purchase', 1n ], [ 'view', 1n ] ]
```

Try `parameters: [3]` in place of `parameters: [2]`. Now only the view with
ID `3` counts.

## Connect an Iceberg table

[Open a local table](GUIDE.md#connect-an-iceberg-table) or
[query a catalog](docs/api.md). To create tables, use
[Iceberg TypeScript][tables].

## Read a newer snapshot

After a writer appends a row,
[refresh the table](docs/api.md#refresh-a-registered-table) and repeat the
count. Compare the results with the same parameter so only the table version
changes.

## Guides

[Read named rows](GUIDE.md#read-rows-by-column-name) ·
[Stream results](GUIDE.md#stop-a-read-early) ·
[Choose a row budget](GUIDE.md#choose-a-row-budget) ·
[Development](GUIDE.md#development)

[tables]: https://github.com/Lakehouse-Typescript/iceberg-typescript#quickstart

[npm-package]: https://www.npmjs.com/package/iceberg-sql

[features]:
https://github.com/Lakehouse-Typescript/iceberg-sql/blob/main/FEATURES.md

[guide]: https://github.com/Lakehouse-Typescript/iceberg-sql/blob/main/GUIDE.md

[ecosystem]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
