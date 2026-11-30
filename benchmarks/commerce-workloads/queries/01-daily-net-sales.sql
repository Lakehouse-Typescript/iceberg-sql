SELECT o.order_date,
       o.sales_channel,
       COUNT(DISTINCT o.order_id) AS orders,
       SUM(i.quantity * i.unit_price - i.discount_amount) AS net_sales
FROM orders o
JOIN order_items i ON i.order_id = o.order_id
WHERE o.order_status IN ('shipped', 'delivered')
GROUP BY o.order_date, o.sales_channel
ORDER BY o.order_date, o.sales_channel;
