SELECT s.s_nationkey, COUNT(*) AS supplier_count
FROM supplier s
WHERE NOT EXISTS (
  SELECT 1 FROM lineitem l
  WHERE l.l_suppkey = s.s_suppkey AND l.l_shipmode = 'RAIL'
    AND l.l_shipdate >= DATE '1997-11-01' AND l.l_shipdate < DATE '1997-12-01'
)
GROUP BY s.s_nationkey
ORDER BY s.s_nationkey;
