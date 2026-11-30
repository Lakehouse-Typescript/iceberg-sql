SELECT o.sales_channel,
       EXTRACT(YEAR FROM o.order_date) AS order_year,
       EXTRACT(MONTH FROM o.order_date) AS order_month,
       COUNT(DISTINCT o.order_id) AS baskets,
       CAST(COUNT(*) AS DOUBLE) / COUNT(DISTINCT o.order_id) AS average_lines,
       CAST(SUM(i.quantity) AS DOUBLE)
         / COUNT(DISTINCT o.order_id) AS average_units,
       CAST(
         SUM(i.quantity * i.unit_price - i.discount_amount)
         / COUNT(DISTINCT o.order_id) AS DECIMAL(18,2)
       ) AS average_order_value
FROM orders o
JOIN order_items i ON i.order_id = o.order_id
WHERE o.order_status IN ('shipped', 'delivered')
  AND o.order_date >= DATE '2025-10-01'
GROUP BY o.sales_channel,
         EXTRACT(YEAR FROM o.order_date),
         EXTRACT(MONTH FROM o.order_date)
ORDER BY order_year, order_month, o.sales_channel;
