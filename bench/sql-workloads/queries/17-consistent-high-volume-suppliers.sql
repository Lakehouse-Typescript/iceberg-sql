WITH monthly AS (
  SELECT l_suppkey AS supplier_key,
         EXTRACT(MONTH FROM l_shipdate) AS ship_month,
         SUM(l_quantity) AS quantity
  FROM lineitem
  WHERE l_shipdate >= DATE '1995-04-01' AND l_shipdate < DATE '1995-06-01'
  GROUP BY l_suppkey, EXTRACT(MONTH FROM l_shipdate)
)
SELECT a.supplier_key, a.quantity AS april_quantity, b.quantity AS may_quantity
FROM monthly a
JOIN monthly b ON b.supplier_key = a.supplier_key
WHERE a.ship_month = 4 AND b.ship_month = 5
  AND a.quantity >= 300 AND b.quantity >= 300
ORDER BY may_quantity DESC, a.supplier_key
LIMIT 50;
