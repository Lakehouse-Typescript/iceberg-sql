SELECT o.sales_channel,
       e.event_type,
       COUNT(*) AS event_count,
       COUNT(DISTINCT o.order_id) AS orders,
       SUM(i.quantity * i.unit_price - i.discount_amount) AS net_sales
FROM web_events e
JOIN orders o ON o.order_id = e.order_id
JOIN order_items i ON i.order_id = o.order_id
WHERE e.event_type = 'purchase'
  AND e.event_date >= DATE '2025-10-01'
  AND e.event_date < DATE '2026-01-01'
GROUP BY o.sales_channel, e.event_type
ORDER BY o.sales_channel, e.event_type;
