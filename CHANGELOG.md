# Changelog

## 0.9.1 — 2026-12-24

- Push eligible filters below two-input inner joins while preserving outer-join results.

## 0.9.0 — 2026-12-21

- Spill large Iceberg `MERGE` source indexes and high-cardinality aggregate
  groups to SQLite on Node.js.
- Use Iceberg TypeScript 0.9.1 or later for external merge source indexes.
- Export stable SQL error definitions through `iceberg-sql/errors`.
- Keep SQL work-memory limits consistent across aggregate and merge paths.

## 0.8.0 — 2026-12-20

- Add geometry and geography values, WKB conversion, SRID functions, and
  Iceberg spatial type support.
- Add ordered `LISTAGG` and `STRING_AGG`, collection element access, and
  Iceberg-native result conversion.
- Add a join-comparison limit and improve join, top-N, and metadata-table
  planning.
- Keep REST metadata scans pinned to the loaded table metadata.
- Use lower-bound-only dependency ranges, including the Iceberg TypeScript
  peer dependency.

## 0.7.0 — 2026-12-12

### Breaking changes

- Use `SqlCatalogTable`, `SqlCatalogView`, and `SqlSchemaEdit` for SQL catalog
  adapters; these replace `CatalogTable`, `CatalogView`, and `SchemaEdit`.
- Read append and overwrite counts from `rowsWritten`, and use
  `SqlColumnBatch` for SQL table provider scan batches.
- Handle syntax failures with `SqlSyntaxError` or `getSqlErrorCode()`;
  `SqlSyntaxError` now extends `SqlError`.

### Compatibility

- Support `iceberg-typescript` 0.6.x, 0.7.x, and 0.8.x as optional peer
  dependencies.

### Improvements

- Bind temporal SQL parameters with `date()` or `timestamp()`.
- Report exact `rowsAffected` counts and committed Iceberg snapshot IDs when
  available.
- Give table provider storage failures stable `FILE_NOT_FOUND` or `IO_FAILURE`
  codes, retaining the source error as `cause`.
- Map missing catalog resources to their stable SQL error codes.
- Use the statement's selected catalog when resolving SQL view defaults.
- Preserve timestamp precision and distinguish zoned timestamp types in Spark
  date functions.
- Return Spark-compatible JSON path results and Unicode title case.
- Preserve JSON decimal scale and name BIGINT or Iceberg long range errors.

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
