SELECT c.c_mktsegment,
       COUNT(*) - COUNT(o.o_orderkey) AS customers_without_open_orders,
       COUNT(o.o_orderkey) AS open_order_count
FROM customer c
LEFT JOIN orders o ON o.o_custkey = c.c_custkey AND o.o_orderstatus = 'O'
  AND o.o_orderdate >= DATE '1997-01-01' AND o.o_orderdate < DATE '1998-01-01'
GROUP BY c.c_mktsegment
ORDER BY c.c_mktsegment;
