SELECT s.shipment_id,
       s.order_id,
       s.warehouse_id,
       s.carrier,
       s.ship_date,
       s.promised_date
FROM shipments s
WHERE s.shipment_status <> 'delivered'
  AND s.promised_date < DATE '2026-01-01'
  AND NOT EXISTS (
    SELECT 1
    FROM shipments delivered
    WHERE delivered.order_id = s.order_id
      AND delivered.shipment_status = 'delivered'
  )
ORDER BY s.promised_date, s.shipment_id
LIMIT 200;
