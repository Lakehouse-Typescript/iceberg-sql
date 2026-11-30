SELECT payment_method,
       processor,
       payment_status,
       COUNT(*) AS attempts,
       SUM(amount) AS attempted_amount
FROM payments
WHERE payment_date >= DATE '2025-09-01'
  AND payment_date < DATE '2025-12-01'
GROUP BY payment_method, processor, payment_status
ORDER BY payment_method, processor, payment_status;
