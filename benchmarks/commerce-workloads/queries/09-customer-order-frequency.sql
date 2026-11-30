WITH customer_orders AS (
  SELECT customer_id, COUNT(*) AS order_count
  FROM orders
  WHERE order_status IN ('shipped', 'delivered')
  GROUP BY customer_id
)
SELECT CASE
         WHEN order_count = 1 THEN 'one'
         WHEN order_count BETWEEN 2 AND 4 THEN 'two_to_four'
         ELSE 'five_plus'
       END AS frequency_band,
       COUNT(*) AS customers
FROM customer_orders
GROUP BY frequency_band
ORDER BY frequency_band;
