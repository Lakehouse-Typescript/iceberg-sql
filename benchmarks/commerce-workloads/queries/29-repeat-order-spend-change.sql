WITH basket_sales AS (
  SELECT o.customer_id,
         o.order_id,
         o.order_date,
         SUM(i.quantity * i.unit_price - i.discount_amount) AS net_sales
  FROM orders o
  JOIN order_items i ON i.order_id = o.order_id
  WHERE o.order_status IN ('shipped', 'delivered')
    AND o.order_date >= DATE '2025-10-01'
  GROUP BY o.customer_id, o.order_id, o.order_date
), transitions AS (
  SELECT customer_id,
         net_sales,
         LAG(net_sales) OVER (
           PARTITION BY customer_id ORDER BY order_date, order_id
         ) AS previous_net_sales
  FROM basket_sales
)
SELECT c.customer_segment,
       COUNT(*) AS repeat_purchases,
       CAST(AVG(t.net_sales - t.previous_net_sales) AS DECIMAL(18,2))
         AS average_spend_change
FROM transitions t
JOIN customers c ON c.customer_id = t.customer_id
WHERE t.previous_net_sales IS NOT NULL
GROUP BY c.customer_segment
ORDER BY c.customer_segment;
