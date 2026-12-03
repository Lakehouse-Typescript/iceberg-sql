# Changelog

- Read Iceberg tables at a chosen snapshot, timestamp, branch, or tag, with
  exact filters applied during scans.
- Apply row-level SQL changes to branches while preserving exact merge keys.
- Use more Spark-compatible string, regular expression, JSON, and interval
  expressions.
- Run `SEMI` and `ANTI` joins, and use correlated expressions in aggregates
  and window queries.
- Run joins, aggregates, top-N queries, and window sorts faster while keeping
  query memory within configured limits.
- Preserve timestamp and value behavior across SQL evaluation and Iceberg
  scans.
