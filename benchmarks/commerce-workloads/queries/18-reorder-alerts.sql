SELECT w.region,
       m.warehouse_id,
       p.product_id,
       p.category,
       SUM(CASE
             WHEN m.movement_type IN ('receipt', 'return') THEN m.quantity
             ELSE -m.quantity
           END) AS estimated_units_on_hand
FROM inventory_movements m
JOIN products p ON p.product_id = m.product_id
JOIN warehouses w ON w.warehouse_id = m.warehouse_id
WHERE m.movement_date >= DATE '2025-07-01'
GROUP BY w.region, m.warehouse_id, p.product_id, p.category
HAVING SUM(CASE
             WHEN m.movement_type IN ('receipt', 'return') THEN m.quantity
             ELSE -m.quantity
           END) < 15
ORDER BY estimated_units_on_hand, w.region, m.warehouse_id, p.product_id
LIMIT 100;
