SELECT t.ticket_category,
       t.priority,
       s.carrier,
       COUNT(*) AS tickets,
       AVG(t.resolution_hours) AS average_resolution_hours,
       AVG(t.days_after_delivery) AS average_days_after_delivery
FROM support_tickets t
JOIN shipments s ON s.order_id = t.order_id
WHERE t.created_date >= DATE '2025-07-01'
  AND t.created_date < DATE '2026-01-01'
  AND s.shipment_status = 'delivered'
GROUP BY t.ticket_category, t.priority, s.carrier
ORDER BY tickets DESC, t.ticket_category, t.priority, s.carrier;
