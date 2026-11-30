WITH monthly_sales AS (
  SELECT EXTRACT(YEAR FROM o.order_date) AS sales_year,
         EXTRACT(MONTH FROM o.order_date) AS sales_month,
         o.sales_channel,
         SUM(i.quantity * i.unit_price - i.discount_amount) AS net_sales
  FROM orders o
  JOIN order_items i ON i.order_id = o.order_id
  WHERE o.order_status IN ('shipped', 'delivered')
    AND o.order_date >= DATE '2025-10-01'
  GROUP BY EXTRACT(YEAR FROM o.order_date),
           EXTRACT(MONTH FROM o.order_date), o.sales_channel
), with_previous AS (
  SELECT *, LAG(net_sales) OVER (
    PARTITION BY sales_channel ORDER BY sales_year, sales_month
  ) AS previous_month_sales
  FROM monthly_sales
)
SELECT sales_year, sales_month, sales_channel, net_sales,
       previous_month_sales,
       net_sales - previous_month_sales AS sales_change
FROM with_previous
ORDER BY sales_channel, sales_year, sales_month;
