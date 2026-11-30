WITH customer_orders AS (
  SELECT customer_id, COUNT(*) AS order_count
  FROM orders
  WHERE order_status <> 'cancelled'
  GROUP BY customer_id
)
SELECT c.region,
       c.loyalty_tier,
       COUNT(*) AS active_customers,
       SUM(CASE WHEN co.order_count > 1 THEN 1 ELSE 0 END) AS repeat_customers
FROM customer_orders co
JOIN customers c ON c.customer_id = co.customer_id
GROUP BY c.region, c.loyalty_tier
ORDER BY c.region, c.loyalty_tier;
