WITH ranked AS (
  SELECT o_orderpriority, o_orderkey, o_totalprice,
         ROW_NUMBER() OVER (
           PARTITION BY o_orderpriority ORDER BY o_totalprice DESC, o_orderkey
         ) AS position
  FROM orders
  WHERE o_orderdate >= DATE '1996-04-01' AND o_orderdate < DATE '1996-07-01'
)
SELECT o_orderpriority, o_orderkey, o_totalprice, position
FROM ranked
WHERE position <= 10
ORDER BY o_orderpriority, position;
