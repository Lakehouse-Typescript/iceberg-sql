WITH customer_value AS (
  SELECT o.customer_id,
         SUM(i.quantity * i.unit_price - i.discount_amount)
           AS trailing_year_sales
  FROM orders o
  JOIN order_items i ON i.order_id = o.order_id
  WHERE o.order_status IN ('shipped', 'delivered')
    AND o.order_date >= DATE '2025-01-01'
  GROUP BY o.customer_id
)
SELECT c.customer_segment,
       c.loyalty_tier,
       COUNT(*) AS customers,
       CAST(AVG(v.trailing_year_sales) AS DECIMAL(18,2))
         AS average_customer_sales,
       MAX(v.trailing_year_sales) AS maximum_customer_sales
FROM customer_value v
JOIN customers c ON c.customer_id = v.customer_id
GROUP BY c.customer_segment, c.loyalty_tier
ORDER BY c.customer_segment, c.loyalty_tier;
