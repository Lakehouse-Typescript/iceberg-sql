SELECT return_reason,
       return_status,
       COUNT(*) AS return_lines,
       AVG(processing_days) AS average_processing_days,
       SUM(refund_amount) AS refunds
FROM returns
WHERE return_date >= DATE '2025-04-01'
  AND return_date < DATE '2026-01-01'
GROUP BY return_reason, return_status
ORDER BY return_reason, return_status;
