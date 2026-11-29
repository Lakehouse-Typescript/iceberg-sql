SELECT o_orderstatus, o_orderpriority, COUNT(*) AS order_count
FROM orders
GROUP BY o_orderstatus, o_orderpriority
ORDER BY o_orderstatus, o_orderpriority;
