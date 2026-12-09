# Upgrade to 0.6.0

Version 0.6.0 aligns catalog and provider types with their SQL use, clarifies
write counts, and gives SQL errors a shared base class. If you use Iceberg
tables, install the compatible package versions:

```sh
npm install iceberg-sql@0.6.0 iceberg-typescript@0.7.0
```

## Update public type names

Import these SQL-specific names from `iceberg-sql`:

| Previous name | Current name |
| --- | --- |
| `CatalogTable` | `SqlCatalogTable` |
| `CatalogView` | `SqlCatalogView` |
| `SchemaEdit` | `SqlSchemaEdit` |
| `ColumnBatch` | `SqlColumnBatch` |

```ts
import type {
  SqlCatalogTable,
  SqlCatalogView,
  SqlColumnBatch,
  SqlSchemaEdit,
} from 'iceberg-sql';
```

## Read write counts by operation

Append and overwrite results report `rowsWritten`. Delete, update, and merge
results report `rowsAffected` when the provider returns an exact count:

```ts
const result = await session.execute(
  'INSERT INTO events VALUES ($1)',
  { parameters: [42] },
);

if (result.kind === 'write' && result.operation === 'append') {
  console.log(result.rowsWritten);
}
```

## Handle SQL syntax errors

`SqlSyntaxError` extends `SqlError` and exposes the stable code
`SYNTAX_ERROR`. Use `instanceof SqlSyntaxError` for its source positions, or
`getSqlErrorCode(error)` for code-based handling:

Switch `instanceof SyntaxError` checks to `instanceof SqlSyntaxError` or
`getSqlErrorCode()`.

```ts
import { getSqlErrorCode, SqlSyntaxError } from 'iceberg-sql';

try {
  await session.query('SELECT FROM events');
} catch (error) {
  if (error instanceof SqlSyntaxError) {
    console.error(error.line, error.column);
  } else if (getSqlErrorCode(error) === 'SYNTAX_ERROR') {
    console.error('Check the SQL statement');
  }
}
```

## Bind temporal values

Create typed SQL parameters with `date()` and `timestamp()`:

```ts
import { date, timestamp } from 'iceberg-sql';

await session.query(
  'SELECT event_id FROM events WHERE event_date = $1 AND event_time < $2',
  { parameters: [date('2026-12-09'), timestamp('2026-12-09T10:15:30Z')] },
);
```

The rows on a query stream form a single-pass cursor. Call `session.stream()`
again when the application needs to execute the query again.
