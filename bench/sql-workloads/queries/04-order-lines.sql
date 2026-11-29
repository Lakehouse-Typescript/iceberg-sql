SELECT l_orderkey, l_linenumber, l_partkey, l_quantity, l_extendedprice,
       l_shipdate
FROM lineitem
WHERE l_orderkey IN (104960, 524289, 1048578, 2097153, 4194304)
ORDER BY l_orderkey, l_linenumber;
