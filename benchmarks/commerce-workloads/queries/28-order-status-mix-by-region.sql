SELECT c.region,
       COUNT(*) AS orders,
       SUM(CASE
             WHEN o.order_status = 'delivered' THEN 1 ELSE 0
           END) AS delivered,
       SUM(CASE
             WHEN o.order_status = 'shipped' THEN 1 ELSE 0
           END) AS shipped,
       SUM(CASE
             WHEN o.order_status = 'processing' THEN 1 ELSE 0
           END) AS processing,
       SUM(CASE
             WHEN o.order_status = 'cancelled' THEN 1 ELSE 0
           END) AS cancelled
FROM orders o
JOIN customers c ON c.customer_id = o.customer_id
WHERE o.order_date >= DATE '2025-07-01'
GROUP BY c.region
ORDER BY c.region;
