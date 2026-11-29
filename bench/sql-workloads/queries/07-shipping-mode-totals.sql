SELECT l_shipmode, COUNT(*) AS line_count,
       SUM(l_quantity) AS quantity, SUM(l_extendedprice) AS gross_revenue
FROM lineitem
WHERE l_shipmode IN ('SHIP', 'RAIL', 'TRUCK')
GROUP BY l_shipmode
ORDER BY l_shipmode;
