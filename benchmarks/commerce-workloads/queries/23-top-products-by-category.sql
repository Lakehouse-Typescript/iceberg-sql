WITH product_sales AS (
  SELECT i.product_id,
         SUM(i.quantity) AS units_sold,
         SUM(i.quantity * i.unit_price - i.discount_amount) AS net_sales
  FROM order_items i
  JOIN orders o ON o.order_id = i.order_id
  WHERE o.order_status IN ('shipped', 'delivered')
    AND o.order_date >= DATE '2025-10-01'
  GROUP BY i.product_id
), ranked AS (
  SELECT p.category,
         p.product_id,
         p.brand,
         s.units_sold,
         s.net_sales,
         ROW_NUMBER() OVER (
           PARTITION BY p.category ORDER BY s.net_sales DESC, p.product_id
         ) AS category_rank
  FROM product_sales s
  JOIN products p ON p.product_id = s.product_id
)
SELECT category, product_id, brand, units_sold, net_sales, category_rank
FROM ranked
WHERE category_rank <= 3
ORDER BY category, category_rank;
