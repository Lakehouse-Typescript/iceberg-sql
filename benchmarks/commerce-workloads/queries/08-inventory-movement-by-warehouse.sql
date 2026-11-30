SELECT w.region,
       w.warehouse_id,
       p.category,
       m.movement_type,
       COUNT(*) AS movements,
       SUM(m.quantity) AS units
FROM inventory_movements m
JOIN warehouses w ON w.warehouse_id = m.warehouse_id
JOIN products p ON p.product_id = m.product_id
WHERE m.movement_date >= DATE '2025-10-01'
  AND m.movement_date < DATE '2026-01-01'
GROUP BY w.region, w.warehouse_id, p.category, m.movement_type
ORDER BY w.region, w.warehouse_id, p.category, m.movement_type;
