SELECT l_partkey
FROM lineitem
WHERE l_shipmode = 'AIR'
  AND l_shipdate >= DATE '1994-09-01' AND l_shipdate < DATE '1994-12-01'
INTERSECT
SELECT l_partkey
FROM lineitem
WHERE l_shipmode = 'RAIL'
  AND l_shipdate >= DATE '1994-09-01' AND l_shipdate < DATE '1994-12-01'
ORDER BY l_partkey
LIMIT 100;
