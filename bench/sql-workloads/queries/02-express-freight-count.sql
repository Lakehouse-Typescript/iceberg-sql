SELECT COUNT(*) AS line_count
FROM lineitem
WHERE l_shipdate >= DATE '1996-04-01'
  AND l_shipdate < DATE '1996-07-01'
  AND l_shipmode IN ('AIR', 'REG AIR');
