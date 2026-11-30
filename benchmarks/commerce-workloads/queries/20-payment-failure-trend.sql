SELECT EXTRACT(YEAR FROM payment_date) AS payment_year,
       EXTRACT(MONTH FROM payment_date) AS payment_month,
       processor,
       COUNT(*) AS attempts,
       SUM(CASE WHEN payment_status = 'failed' THEN 1 ELSE 0 END) AS failures,
       SUM(
         CASE WHEN payment_status = 'captured' THEN amount ELSE 0 END
       ) AS captured_amount
FROM payments
WHERE payment_date >= DATE '2025-01-01'
GROUP BY EXTRACT(YEAR FROM payment_date),
         EXTRACT(MONTH FROM payment_date), processor
ORDER BY payment_year, payment_month, processor;
