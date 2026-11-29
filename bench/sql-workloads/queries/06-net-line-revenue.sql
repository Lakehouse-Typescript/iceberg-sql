SELECT COUNT(*) AS line_count,
       SUM(l_extendedprice * (1 - l_discount)) AS net_revenue,
       SUM(l_extendedprice * l_discount) AS discount_value,
       SUM(l_quantity) AS quantity
FROM lineitem;
