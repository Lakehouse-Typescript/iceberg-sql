WITH session_funnel AS (
  SELECT session_id,
         sales_channel,
         MAX(
           CASE WHEN event_type = 'add_to_cart' THEN 1 ELSE 0 END
         ) AS added_to_cart,
         MAX(CASE WHEN event_type = 'purchase' THEN 1 ELSE 0 END) AS purchased
  FROM web_events
  WHERE event_date >= DATE '2025-10-01'
    AND event_date < DATE '2026-01-01'
  GROUP BY session_id, sales_channel
)
SELECT sales_channel,
       COUNT(*) AS sessions_with_cart,
       SUM(CASE WHEN purchased = 0 THEN 1 ELSE 0 END) AS abandoned_sessions
FROM session_funnel
WHERE added_to_cart = 1
GROUP BY sales_channel
ORDER BY sales_channel;
