# Iceberg SQL — Query Apache Iceberg tables in TypeScript

Run embedded SQL over Apache Iceberg tables and in-memory data from TypeScript or JavaScript. Bind query parameters, stream rows and select a saved snapshot to reproduce a result.

Node.js 22.15+ · [`iceberg-sql` on npm](https://www.npmjs.com/package/iceberg-sql) · [Features](https://github.com/Lakehouse-Typescript/iceberg-sql/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quickstart

```sh
npm install iceberg-sql
```

Save this as `example.mjs`. The query uses an in-memory table and counts events by category, starting at the ID bound to `$1`.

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

Run `node example.mjs`. Each category has one event, and the counts are JavaScript `bigint` values.

```text
[ [ 'purchase', 1n ], [ 'view', 1n ] ]
```

Change `parameters: [2]` to `parameters: [3]` to select just the view.

## Connect an Iceberg table

[Open a local table](https://github.com/Lakehouse-Typescript/iceberg-sql/blob/main/GUIDE.md#connect-an-iceberg-table) or [query a catalog](docs/api.md). To create tables, use [Iceberg TypeScript][tables].

## Guides

[Read named rows](https://github.com/Lakehouse-Typescript/iceberg-sql/blob/main/GUIDE.md#read-rows-by-column-name) · [Stream results](https://github.com/Lakehouse-Typescript/iceberg-sql/blob/main/GUIDE.md#stop-a-read-early) · [Choose a row budget](https://github.com/Lakehouse-Typescript/iceberg-sql/blob/main/GUIDE.md#choose-a-row-budget) · [Development](https://github.com/Lakehouse-Typescript/iceberg-sql/blob/main/GUIDE.md#development)

[tables]: https://github.com/Lakehouse-Typescript/iceberg-typescript#quickstart
