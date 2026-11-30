SELECT w.region,
       s.warehouse_id,
       EXTRACT(YEAR FROM s.ship_date) AS ship_year,
       EXTRACT(MONTH FROM s.ship_date) AS ship_month,
       COUNT(*) AS shipments,
       SUM(
         CASE WHEN s.delivery_date <= s.promised_date THEN 1 ELSE 0 END
       ) AS on_time
FROM shipments s
JOIN warehouses w ON w.warehouse_id = s.warehouse_id
WHERE s.ship_date >= DATE '2025-01-01'
GROUP BY w.region, s.warehouse_id,
         EXTRACT(YEAR FROM s.ship_date), EXTRACT(MONTH FROM s.ship_date)
ORDER BY w.region, s.warehouse_id, ship_year, ship_month;
