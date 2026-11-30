SELECT o_orderstatus, o_orderpriority,
       GROUPING_ID(o_orderstatus, o_orderpriority) AS level_id,
       COUNT(*) AS order_count, SUM(o_totalprice) AS total_value
FROM orders
WHERE o_orderdate >= DATE '1995-01-01' AND o_orderdate < DATE '1995-04-01'
GROUP BY ROLLUP (o_orderstatus, o_orderpriority)
ORDER BY level_id, o_orderstatus NULLS FIRST, o_orderpriority NULLS FIRST;
