WITH region(r_regionkey, r_name) AS (VALUES (1, 'AMERICA'), (2, 'EUROPE')),
nation(n_nationkey, n_regionkey, n_name) AS (
  VALUES (1, 1, 'CANADA'), (2, 2, 'FRANCE')
),
supplier(s_suppkey, s_nationkey) AS (VALUES (1, 1), (2, 1), (3, 2)),
customer(c_custkey, c_mktsegment) AS (
  VALUES (1, 'BUILDING'), (2, 'AUTOMOBILE'), (3, 'AUTOMOBILE')
),
orders(o_orderkey, o_custkey, o_orderdate, o_orderstatus, o_orderpriority,
       o_totalprice) AS (
  VALUES (104960, 1, DATE '1996-04-01', 'O', '1-URGENT', 120.05),
         (524289, 1, DATE '1995-02-01', 'F', '2-HIGH', 44.00),
         (1048578, 1, DATE '1994-05-07', 'O', '3-MEDIUM', 81.00),
         (2097153, 2, DATE '1997-08-01', 'O', '2-HIGH', 50.00),
         (4194304, 2, DATE '1995-01-23', 'O', '2-HIGH', 41.80),
         (6, 2, DATE '1994-01-02', 'F', '1-URGENT', 10.25),
         (7, 2, DATE '1996-04-05', 'F', '1-URGENT', 120.05)
),
copies(n) AS (VALUES (1), (2), (3), (4), (5)),
lineitem(l_orderkey, l_linenumber, l_partkey, l_suppkey, l_quantity,
         l_extendedprice, l_discount, l_shipdate, l_shipmode, l_returnflag) AS (
  VALUES (104960, 1, 11, 1, 8.00, 100.10, 0.08, DATE '1996-04-10', 'AIR', 'R'),
         (104960, 2, 12, 1, 7.00, 20.95, 0.10, DATE '1996-04-10', 'AIR', 'N'),
         (524289, 1, 13, 1, 310.00, 44.00, 0.01,
          DATE '1995-04-10', 'SHIP', 'N'),
         (524289, 2, 13, 1, 320.00, 44.00, 0.01,
          DATE '1995-05-10', 'TRUCK', 'N'),
         (1048578, 1, 15, 1, 21.00, 81.00, 0.03, DATE '1994-09-26', 'AIR', 'N'),
         (2097153, 1, 15, 2, 30.00, 50.00, 0.04,
          DATE '1994-11-03', 'RAIL', 'N'),
         (4194304, 1, 14, 2, 5.00, 41.80, 0.00, DATE '1997-11-11', 'RAIL', 'N'),
         (1048578, 2, 16, 1, 12.00, 30.00, 0.00, DATE '1997-07-11', 'SHIP', 'N')
  UNION ALL
  SELECT 6, (a.n - 1) * 5 + b.n, 11, 1, 6.25, 10.25, 0.00,
         DATE '1994-01-04', 'SHIP', 'R'
  FROM copies a CROSS JOIN copies b
)
