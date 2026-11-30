SELECT l_orderkey, l_linenumber, l_extendedprice * l_discount AS discount_value
FROM lineitem
WHERE l_shipdate >= DATE '1996-01-01' AND l_shipdate < DATE '1997-01-01'
  AND l_discount >= 0.08
ORDER BY discount_value DESC, l_orderkey, l_linenumber
LIMIT 100;
