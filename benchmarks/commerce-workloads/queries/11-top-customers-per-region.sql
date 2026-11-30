WITH customer_sales AS (
  SELECT o.customer_id,
         SUM(i.quantity * i.unit_price - i.discount_amount) AS net_sales
  FROM orders o
  JOIN order_items i ON i.order_id = o.order_id
  WHERE o.order_status IN ('shipped', 'delivered')
    AND o.order_date >= DATE '2025-10-01'
  GROUP BY o.customer_id
), regional_sales AS (
  SELECT c.region, c.customer_id, c.loyalty_tier, s.net_sales
  FROM customer_sales s
  JOIN customers c ON c.customer_id = s.customer_id
), ranked AS (
  SELECT *, ROW_NUMBER() OVER (
    PARTITION BY region ORDER BY net_sales DESC, customer_id
  ) AS sales_rank
  FROM regional_sales
)
SELECT region, customer_id, loyalty_tier, net_sales, sales_rank
FROM ranked
WHERE sales_rank <= 5
ORDER BY region, sales_rank;
