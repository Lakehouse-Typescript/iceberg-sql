# Changelog

## Unreleased

### Breaking changes

- Use `SqlCatalogTable`, `SqlCatalogView`, and `SqlSchemaEdit` for SQL catalog
  adapters in place of `CatalogTable`, `CatalogView`, and `SchemaEdit`.
- Use `rowsWritten` for append and overwrite results and `SqlColumnBatch`
  for batches from SQL table providers.
- Use `SqlSyntaxError` or `getSqlErrorCode()` to identify syntax failures;
  `SqlSyntaxError` belongs to the `SqlError` hierarchy.

### Other changes

- Support `iceberg-typescript` 0.6.x and 0.7.x as the optional Iceberg peer and
  compile-check the catalog methods used by the adapters.
- Use `date()` or `timestamp()` to bind temporal SQL parameters.
- Classify table provider storage failures with `FILE_NOT_FOUND` or
  `IO_FAILURE` and retain the original error as `cause`.
- Return exact `rowsAffected` counts and new snapshot IDs when an Iceberg
  table provider supplies them.
- Map missing catalog resources to their stable SQL error codes.

## 0.5.0 — 2026-12-07

- Add the `register_table` procedure and return structured registration
  results.
- Improve catalog routing, cancellation, and commit outcome reporting.
- Refine Spark date parsing, JSON and decimal values, and row mutation rules.
- Expand SQL correctness and session management coverage.

## 0.4.1 — 2026-12-06

- Support both `iceberg-typescript` 0.4.x and 0.5.x.

## 0.4.0 — 2026-12-06

- Improve SQL joins, `MERGE`, row mutations, and Iceberg branch and snapshot
  selection.
- Keep Iceberg position-delete reads within configured query memory limits.
- Clarify the API guide and improve expression and temporal handling.
- Require `iceberg-typescript` 0.4.x for package interoperability.

## 0.3.0 — 2026-12-05

- Separate the core table provider from optional optimization, snapshot, and
  write capabilities, with dedicated Iceberg provider and column types.
- Use `memorySource()` and options objects for Iceberg table projections.
- Return operation-specific results from append, overwrite, and row mutations.
- Stream catalog namespace and table listings when adapters provide iterators.
- Align REST catalog create, drop, and cleanup options with REST operations.
- Expand the public SQL types for catalogs, table administration, and Iceberg
  writes.
- Keep SQL syntax errors compatible with JavaScript `SyntaxError` while
  exposing the stable `SYNTAX_ERROR` code.

## 0.2.0 — 2026-12-04

- Read Iceberg tables at a chosen snapshot, timestamp, branch, or tag, with
  exact filters applied during scans.
- Apply row-level SQL changes to branches while preserving exact merge keys.
- Manage Iceberg catalogs, namespaces, tables, and views from SQL.
- Configure REST catalog namespace listing for either supported method
  signature.
- Use more Spark-compatible string, regular expression, JSON, and interval
  expressions.
- Run `SEMI` and `ANTI` joins, and use correlated expressions in aggregates
  and window queries.
- Run joins, aggregates, top-N queries, and window sorts faster while keeping
  query memory within configured limits.
- Preserve timestamp and value behavior across SQL evaluation and Iceberg
  scans.
