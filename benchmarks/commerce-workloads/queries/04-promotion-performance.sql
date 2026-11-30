SELECT p.promotion_id,
       p.promotion_type,
       p.sales_channel,
       COUNT(DISTINCT o.order_id) AS orders,
       SUM(i.discount_amount) AS discount_spend,
       SUM(i.quantity * i.unit_price - i.discount_amount) AS net_sales
FROM promotions p
JOIN orders o ON o.promotion_id = p.promotion_id
JOIN order_items i ON i.order_id = o.order_id
WHERE o.order_status IN ('shipped', 'delivered')
GROUP BY p.promotion_id, p.promotion_type, p.sales_channel
ORDER BY net_sales DESC, p.promotion_id;
