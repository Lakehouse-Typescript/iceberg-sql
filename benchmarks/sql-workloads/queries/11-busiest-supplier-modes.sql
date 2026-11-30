SELECT l_suppkey, l_shipmode, COUNT(*) AS line_count
FROM lineitem
WHERE l_shipdate >= DATE '1994-01-01' AND l_shipdate < DATE '1995-01-01'
GROUP BY l_suppkey, l_shipmode
HAVING COUNT(*) >= 25
ORDER BY line_count DESC, l_suppkey, l_shipmode
LIMIT 50;
