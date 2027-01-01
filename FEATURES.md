# Iceberg SQL features

[Project overview](README.md) · [Quick start](README.md#quickstart) · [Guide](GUIDE.md)

## Query data in process

- Register in-memory data and Iceberg tables in a TypeScript session.
- Run SQL against the latest table state or select a saved version.

## Control how results arrive

- Collect rows or iterate a stream and stop after the first matching records.
- Cancel a read and reuse the session for later queries.

## Plan and bound work

- Inspect execution plans and set row budgets before collecting results.
- Connect a custom table provider to the query engine.

[Connect an Iceberg table](README.md#connect-an-iceberg-table) ·
[Stop a read early](GUIDE.md#stop-a-read-early) ·
[Choose a row budget](GUIDE.md#choose-a-row-budget) ·
[API guide](docs/api.md)
