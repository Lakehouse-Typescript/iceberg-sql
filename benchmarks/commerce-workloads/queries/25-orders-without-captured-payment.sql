SELECT o.order_id,
       o.customer_id,
       o.order_date,
       o.order_status
FROM orders o
WHERE o.order_status IN ('shipped', 'delivered')
  AND NOT EXISTS (
    SELECT 1
    FROM payments p
    WHERE p.order_id = o.order_id
      AND p.payment_status = 'captured'
  )
ORDER BY o.order_date, o.order_id
LIMIT 200;
