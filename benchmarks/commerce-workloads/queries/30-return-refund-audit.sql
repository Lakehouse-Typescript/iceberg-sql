WITH refund_events AS (
  SELECT return_date AS event_date,
         'return' AS source,
         return_reason AS reason,
         refund_amount AS amount
  FROM returns
  WHERE return_status IN ('approved', 'refunded')
  UNION ALL
  SELECT payment_date AS event_date,
         'payment' AS source,
         payment_method AS reason,
         amount
  FROM payments
  WHERE payment_status = 'refunded'
)
SELECT EXTRACT(YEAR FROM event_date) AS event_year,
       EXTRACT(MONTH FROM event_date) AS event_month,
       source,
       reason,
       COUNT(*) AS events,
       SUM(amount) AS amount
FROM refund_events
GROUP BY EXTRACT(YEAR FROM event_date), EXTRACT(MONTH FROM event_date),
         source, reason
ORDER BY event_year, event_month, source, reason;
