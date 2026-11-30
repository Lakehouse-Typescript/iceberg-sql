SELECT n.n_name, l.l_shipmode, COUNT(*) AS line_count,
       SUM(l.l_extendedprice) AS freight_value
FROM region r
JOIN nation n ON n.n_regionkey = r.r_regionkey
JOIN supplier s ON s.s_nationkey = n.n_nationkey
JOIN lineitem l ON l.l_suppkey = s.s_suppkey
WHERE r.r_name = 'AMERICA'
  AND l.l_shipdate >= DATE '1997-07-01' AND l.l_shipdate < DATE '1997-10-01'
GROUP BY n.n_name, l.l_shipmode
ORDER BY n.n_name, l.l_shipmode;
