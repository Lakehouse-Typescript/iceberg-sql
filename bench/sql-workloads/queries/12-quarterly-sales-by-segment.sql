SELECT c.c_mktsegment, o.o_orderstatus,
       COUNT(*) AS order_count, SUM(o.o_totalprice) AS total_value
FROM orders o
JOIN customer c ON c.c_custkey = o.o_custkey
WHERE o.o_orderdate >= DATE '1994-04-01' AND o.o_orderdate < DATE '1994-07-01'
GROUP BY c.c_mktsegment, o.o_orderstatus
ORDER BY c.c_mktsegment, o.o_orderstatus;
