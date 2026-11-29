import { date, decimal } from '../../src/index.ts';
import { rows } from './lake.ts';
import type { Workflow } from './lake.ts';

export const analytics: Workflow[] = [
  {
    id: 1,
    title: 'Load a regional dashboard with bound date and region parameters',
    async run(lake) {
      await rows(
        lake.session(),
        'SELECT id, amount FROM orders WHERE region = $1 AND day ' +
          '>= $2 AND status = $3 ORDER BY id',
        [
          [104n, decimal('50.00')],
          [107n, decimal('170.00')],
        ],
        { parameters: ['us', date('2026-01-03'), 'paid'] },
      );
    },
  },
  {
    id: 2,
    title: 'Produce a daily paid revenue report',
    async run(lake) {
      await rows(
        lake.session(),
        'SELECT day, COUNT(*) AS orders_count, SUM(amount) AS ' +
          'gross FROM orders WHERE status = $1 GROUP BY day ORDER BY ' +
          'day',
        [
          [date('2026-01-02'), 2n, decimal('300.00')],
          [date('2026-01-04'), 1n, decimal('50.00')],
          [date('2026-02-01'), 1n, decimal('80.00')],
          [date('2026-02-02'), 1n, decimal('170.00')],
          [date('2026-02-03'), 1n, decimal('300.00')],
        ],
        { parameters: ['paid'] },
      );
    },
  },
  {
    id: 3,
    title: 'Rank the two highest-grossing products',
    async run(lake) {
      await rows(
        lake.session(),
        'SELECT sku, SUM(amount) AS gross FROM orders WHERE status ' +
          "= 'paid' GROUP BY sku ORDER BY gross DESC, sku LIMIT 2",
        [
          ['C', decimal('300.00')],
          ['B', decimal('280.00')],
        ],
      );
    },
  },
  {
    id: 4,
    title: 'Compute net revenue with optional discounts',
    async run(lake) {
      await rows(
        lake.session(),
        'SELECT SUM(amount - COALESCE(discount, 0.00)) AS net FROM ' +
          "orders WHERE status = 'paid'",
        [[decimal('865.00')]],
      );
    },
  },
  {
    id: 5,
    title: 'Reconcile refunds using a conditional aggregate',
    async run(lake) {
      await rows(
        lake.session(),
        "SELECT SUM(amount) FILTER (WHERE status = 'refunded') AS " +
          "refunded, COUNT(*) FILTER (WHERE status = 'cancelled') AS " +
          'cancelled FROM orders',
        [[decimal('100.00'), 1n]],
      );
    },
  },
  {
    id: 6,
    title: 'Join paid sales to customer subscription tiers',
    async run(lake) {
      await rows(
        lake.session(),
        'SELECT c.tier, SUM(o.amount) AS gross FROM orders o JOIN ' +
          "customers c ON o.buyer_id = c.id WHERE o.status = 'paid' " +
          'GROUP BY c.tier ORDER BY c.tier',
        [
          ['pro', decimal('320.00')],
          ['standard', decimal('580.00')],
        ],
      );
    },
  },
  {
    id: 7,
    title: 'Find customers who have never placed an order',
    async run(lake) {
      await rows(
        lake.session(),
        'SELECT c.display_name FROM customers c WHERE NOT EXISTS ' +
          '(SELECT 1 FROM orders o WHERE o.buyer_id = c.id) ORDER BY ' +
          'c.id',
        [['Esta']],
      );
    },
  },
  {
    id: 8,
    title: 'Detect orders missing a product catalog entry',
    async run(lake) {
      await rows(
        lake.session(),
        'SELECT o.id, o.sku FROM orders o LEFT JOIN products p ON ' +
          'o.sku = p.sku WHERE p.sku IS NULL ORDER BY o.id',
        [[104n, 'X']],
      );
    },
  },
  {
    id: 9,
    title: 'Retain zero-sales products in a merchandising report',
    async run(lake) {
      await rows(
        lake.session(),
        'SELECT p.sku, COUNT(o.id) AS paid FROM products p LEFT ' +
          "JOIN orders o ON p.sku = o.sku AND o.status = 'paid' " +
          'GROUP BY p.sku ORDER BY p.sku',
        [
          ['A', 2n],
          ['B', 2n],
          ['C', 1n],
          ['D', 0n],
        ],
      );
    },
  },
  {
    id: 10,
    title: 'Segment orders into high- and standard-value cohorts',
    async run(lake) {
      await rows(
        lake.session(),
        "SELECT CASE WHEN amount >= 150.00 THEN 'high' ELSE " +
          "'standard' END AS cohort, COUNT(*) AS n FROM orders GROUP " +
          'BY cohort ORDER BY cohort',
        [
          ['high', 3n],
          ['standard', 6n],
        ],
      );
    },
  },
  {
    id: 11,
    title: 'Count distinct active buyers and ignore guest checkouts',
    async run(lake) {
      await rows(
        lake.session(),
        'SELECT COUNT(DISTINCT buyer_id) AS buyers FROM orders ' +
          "WHERE status IN ('paid', 'pending')",
        [[4n]],
      );
    },
  },
  {
    id: 12,
    title: 'Flag regions above a gross sales threshold with a named CTE',
    async run(lake) {
      await rows(
        lake.session(),
        'WITH regional(area, gross) AS (SELECT region, SUM(amount) ' +
          "FROM orders WHERE status = 'paid' GROUP BY region HAVING " +
          'SUM(amount) >= 290.00) SELECT area, gross FROM regional ' +
          'ORDER BY gross DESC',
        [
          ['us', decimal('320.00')],
          ['apac', decimal('300.00')],
        ],
      );
    },
  },
  {
    id: 13,
    title: 'Publish year-to-date results with an inclusive reporting window',
    async run(lake) {
      await rows(
        lake.session(),
        'SELECT EXTRACT(YEAR FROM day) AS report_year, SUM(amount) ' +
          "AS gross FROM orders WHERE day BETWEEN DATE '2026-01-01' " +
          "AND DATE '2026-01-31' AND status = 'paid' GROUP BY " +
          'report_year',
        [[2026, decimal('350.00')]],
      );
    },
  },
  {
    id: 14,
    title: 'Find an order owner with case-insensitive Unicode search',
    async run(lake) {
      await rows(
        lake.session(),
        'SELECT display_name FROM customers WHERE display_name ' +
          "ILIKE 'CHLOÉ%' AND marketing IS TRUE",
        [['Chloé']],
      );
    },
  },
  {
    id: 15,
    title: 'Pull a stable page for a support review queue',
    async run(lake) {
      await rows(
        lake.session(),
        'SELECT id, status FROM orders WHERE status NOT IN ' +
          "('refunded', 'cancelled') ORDER BY day DESC, id DESC " +
          'LIMIT 3 OFFSET 1',
        [
          [107n, 'paid'],
          [106n, 'paid'],
          [105n, 'pending'],
        ],
      );
    },
  },
];
