SELECT sales_channel,
       COUNT(DISTINCT session_id) AS sessions,
       COUNT(DISTINCT session_id) FILTER (
         WHERE event_type = 'product_view'
       ) AS product_sessions,
       COUNT(DISTINCT session_id) FILTER (
         WHERE event_type = 'add_to_cart'
       ) AS cart_sessions,
       COUNT(DISTINCT session_id) FILTER (
         WHERE event_type = 'purchase'
       ) AS purchase_sessions
FROM web_events
WHERE event_date >= DATE '2025-10-01'
  AND event_date < DATE '2026-01-01'
GROUP BY sales_channel
ORDER BY sales_channel;
