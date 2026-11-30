SELECT o.order_id,
       o.customer_id,
       o.order_date,
       SUM(i.quantity * i.unit_price - i.discount_amount) AS net_sales
FROM orders o
JOIN order_items i ON i.order_id = o.order_id
WHERE o.order_date >= DATE '2025-10-01'
  AND o.order_date < DATE '2025-11-01'
  AND o.order_status = 'delivered'
GROUP BY o.order_id, o.customer_id, o.order_date
HAVING SUM(i.quantity * i.unit_price - i.discount_amount) >= 500
ORDER BY net_sales DESC, o.order_id
LIMIT 100;
