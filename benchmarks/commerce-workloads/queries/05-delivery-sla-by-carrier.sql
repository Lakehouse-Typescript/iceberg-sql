SELECT s.carrier,
       COUNT(*) AS shipments,
       SUM(
         CASE WHEN s.delivery_date <= s.promised_date THEN 1 ELSE 0 END
       ) AS on_time,
       AVG(s.delivery_days) AS average_days
FROM shipments s
WHERE s.ship_date >= DATE '2025-07-01'
  AND s.ship_date < DATE '2026-01-01'
  AND s.shipment_status = 'delivered'
GROUP BY s.carrier
ORDER BY shipments DESC, s.carrier;
