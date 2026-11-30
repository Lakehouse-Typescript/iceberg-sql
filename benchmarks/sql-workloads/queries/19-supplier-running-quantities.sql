SELECT l_suppkey, l_shipdate, l_orderkey, l_linenumber,
       SUM(l_quantity) OVER (
         PARTITION BY l_suppkey ORDER BY l_shipdate, l_orderkey, l_linenumber
         ROWS BETWEEN 4 PRECEDING AND CURRENT ROW
       ) AS quantity_last_five
FROM lineitem
WHERE l_suppkey BETWEEN 1 AND 40
  AND l_shipdate >= DATE '1996-01-01' AND l_shipdate < DATE '1997-01-01'
ORDER BY l_suppkey, l_shipdate, l_orderkey, l_linenumber;
