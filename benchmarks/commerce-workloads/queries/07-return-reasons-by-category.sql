SELECT p.category,
       r.return_reason,
       r.return_status,
       COUNT(*) AS returned_lines,
       SUM(r.refund_amount) AS refund_amount
FROM returns r
JOIN order_items i ON i.order_id = r.order_id AND i.line_number = r.line_number
JOIN products p ON p.product_id = i.product_id
WHERE r.return_date >= DATE '2025-06-01'
  AND r.return_date < DATE '2026-01-01'
GROUP BY p.category, r.return_reason, r.return_status
ORDER BY p.category, refund_amount DESC, r.return_reason;
