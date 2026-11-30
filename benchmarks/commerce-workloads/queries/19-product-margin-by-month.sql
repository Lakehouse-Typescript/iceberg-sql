SELECT p.category,
       CAST(DATE_TRUNC('month', o.order_date) AS DATE) AS sales_month,
       SUM(i.quantity * i.unit_price - i.discount_amount) AS net_sales,
       SUM(i.quantity * p.unit_cost) AS cost_of_goods,
       SUM(
         i.quantity * i.unit_price - i.discount_amount
           - i.quantity * p.unit_cost
       ) AS gross_margin
FROM orders o
JOIN order_items i ON i.order_id = o.order_id
JOIN products p ON p.product_id = i.product_id
WHERE o.order_status IN ('shipped', 'delivered')
  AND o.order_date >= DATE '2025-10-01'
  AND o.order_date < DATE '2026-01-01'
GROUP BY p.category, CAST(DATE_TRUNC('month', o.order_date) AS DATE)
ORDER BY sales_month, p.category;
