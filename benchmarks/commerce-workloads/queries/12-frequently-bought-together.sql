SELECT p1.category AS category_a,
       p2.category AS category_b,
       COUNT(DISTINCT a.order_id) AS baskets,
       SUM(a.quantity + b.quantity) AS units
FROM order_items a
JOIN order_items b ON b.order_id = a.order_id AND b.product_id > a.product_id
JOIN orders o ON o.order_id = a.order_id
JOIN products p1 ON p1.product_id = a.product_id
JOIN products p2 ON p2.product_id = b.product_id
WHERE o.order_date >= DATE '2025-10-01'
GROUP BY p1.category, p2.category
HAVING COUNT(DISTINCT a.order_id) >= 100
ORDER BY baskets DESC, category_a, category_b
LIMIT 30;
