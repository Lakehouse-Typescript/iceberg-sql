WITH first_orders AS (
  SELECT customer_id, MIN(order_date) AS first_order_date
  FROM orders
  WHERE order_status IN ('shipped', 'delivered')
  GROUP BY customer_id
)
SELECT c.region,
       c.customer_segment,
       COUNT(*) AS customers,
       SUM(
         CASE WHEN f.first_order_date <= c.signup_date + 30 THEN 1 ELSE 0 END
       ) AS ordered_within_30_days
FROM customers c
LEFT JOIN first_orders f ON f.customer_id = c.customer_id
GROUP BY c.region, c.customer_segment
ORDER BY c.region, c.customer_segment;
