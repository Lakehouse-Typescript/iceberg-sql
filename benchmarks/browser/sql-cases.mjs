import {
  accountCount, days, draftRow, eventCount, fileRows, historicalCount,
  rowsPerDay, segmentFor, select,
} from './model.mjs';

const purchase = (row) => row.kind === 'purchase';
const byAmount = (left, right) => right.amount - left.amount ||
  left.id - right.id;

function aggregate(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const group = key(row);
    const values = groups.get(group) ?? [0n, 0n];
    values[0]++;
    values[1] += BigInt(row.amount);
    groups.set(group, values);
  }
  return [...groups].sort(([left], [right]) => left - right)
    .map(([group, values]) => [group, ...values]);
}

function topAccounts(rows) {
  const latest = new Map();
  for (const row of rows) {
    const current = latest.get(row.account);
    if (!current || row.id > current.id) {
      latest.set(row.account, row);
    }
  }
  return [...latest.values()].sort((a, b) => a.account - b.account)
    .slice(0, 100).map(({ account, id }) => [account, id]);
}

function rollingGross(rows) {
  const daily = aggregate(rows, (row) => row.day);
  return daily.map(([day], index) => [day, daily
    .slice(Math.max(0, index - 2), index + 1)
    .reduce((sum, group) => sum + group[2], 0n)]);
}

export const sqlCases = [
  {
    id: 'sql-grid-preview',
    title: 'Open the first 25 rows in the events grid',
    mode: 'preview',
    previewRows: 25,
    sql: 'SELECT id, kind, amount FROM events WHERE id < 4096 LIMIT 25',
    expected: (rows) => select(rows.slice(0, 25), ['id', 'kind', 'amount']),
  },
  {
    id: 'sql-event-lookup',
    title: 'Open one event from a support ticket',
    sql: 'SELECT id, account, note FROM events WHERE id = $1',
    parameters: () => [42007],
    expected: (rows) => select([rows[42007]], ['id', 'account', 'note']),
  },
  {
    id: 'sql-table-count',
    title: 'Show the total event count in the table header',
    sql: 'SELECT COUNT(*) FROM events',
    expected: () => [[BigInt(eventCount)]],
  },
  {
    id: 'sql-active-accounts',
    title: 'Count distinct purchasing accounts per day',
    sql: `SELECT day, COUNT(DISTINCT account) FROM events
          WHERE kind = 'purchase' GROUP BY day ORDER BY day`,
    expected: (rows) => Array.from({ length: days }, (_, day) => {
      const start = day * rowsPerDay;
      const accounts = new Set(rows.slice(start, start + rowsPerDay)
        .filter(purchase).map((row) => row.account));
      return [day, BigInt(accounts.size)];
    }),
  },
  {
    id: 'sql-daily-gross',
    title: 'Load the daily gross sales chart',
    sql: `SELECT day, COUNT(*), SUM(amount) FROM events
          WHERE kind = 'purchase' GROUP BY day ORDER BY day`,
    expected: (rows) => aggregate(rows.filter(purchase), (row) => row.day),
  },
  {
    id: 'sql-top-purchases',
    title: 'Show the 50 largest purchases',
    sql: `SELECT id, amount FROM events WHERE kind = 'purchase'
          ORDER BY amount DESC, id LIMIT 50`,
    expected: (rows) => select(
      rows.filter(purchase).sort(byAmount).slice(0, 50),
      ['id', 'amount'],
    ),
  },
  {
    id: 'sql-deep-page',
    title: 'Jump to a deep page in a sorted audit grid',
    sql: `SELECT id, amount FROM events WHERE kind = 'purchase'
          ORDER BY amount DESC, id LIMIT 50 OFFSET 10000`,
    expected: (rows) => select(rows.filter(purchase).sort(byAmount)
      .slice(10000, 10050), ['id', 'amount']),
  },
  {
    id: 'sql-segment-join',
    title: 'Compare gross sales across customer segments',
    tables: ['events', 'accounts'],
    sql: `SELECT a.segment, COUNT(*), SUM(e.amount) FROM events e
          JOIN accounts a ON e.account = a.account WHERE e.kind = 'purchase'
          GROUP BY a.segment ORDER BY a.segment`,
    expected: (rows) => aggregate(rows.filter((row) => purchase(row) &&
      row.account < accountCount), (row) => segmentFor(row.account)),
  },
  {
    id: 'sql-unmatched-accounts',
    title: 'Count events with no matching customer record',
    tables: ['events', 'accounts'],
    sql: `SELECT COUNT(*) FROM events e WHERE NOT EXISTS
          (SELECT 1 FROM accounts a WHERE a.account = e.account)`,
    expected: (rows) => [[BigInt(rows.filter(({ account }) =>
      account >= accountCount).length)]],
  },
  {
    id: 'sql-gross-rollup',
    title: 'Fill the daily sales pivot and grand total',
    sql: `SELECT day, COUNT(*), SUM(amount) FROM events
          WHERE kind = 'purchase' GROUP BY ROLLUP(day) ORDER BY day NULLS LAST`,
    expected: (rows) => {
      const sales = rows.filter(purchase);
      return [
        ...aggregate(sales, (row) => row.day),
        ...aggregate(sales, () => null),
      ];
    },
  },
  {
    id: 'sql-latest-by-account',
    title: 'List the latest purchase for each customer',
    sql: `WITH ranked AS (SELECT account, id, ROW_NUMBER() OVER
            (PARTITION BY account ORDER BY id DESC) AS ranking FROM events
            WHERE kind = 'purchase')
          SELECT account, id FROM ranked WHERE ranking = 1
          ORDER BY account LIMIT 100`,
    expected: (rows) => topAccounts(rows.filter(purchase)),
  },
  {
    id: 'sql-rolling-gross',
    title: 'Chart the trailing three-day sales total',
    sql: `SELECT day, SUM(SUM(amount)) OVER
            (ORDER BY day ROWS BETWEEN 2 PRECEDING AND CURRENT ROW)
          FROM events WHERE kind = 'purchase' GROUP BY day ORDER BY day`,
    expected: (rows) => rollingGross(rows.filter(purchase)),
  },
  {
    id: 'sql-historical-gross',
    title: 'Review sales as of a historical snapshot',
    sql: `SELECT day, COUNT(*), SUM(amount) FROM events VERSION AS OF $1
          WHERE kind = 'purchase' GROUP BY day ORDER BY day`,
    parameters: ({ historicalSnapshot }) => [BigInt(historicalSnapshot)],
    expected: (rows) => aggregate(rows.slice(0, historicalCount)
      .filter(purchase), (row) => row.day),
  },
  {
    id: 'sql-file-audit',
    title: 'Inspect file sizes and row counts for a table audit',
    sql: `SELECT record_count, COUNT(*) FROM events.files
          GROUP BY record_count ORDER BY record_count`,
    expected: () => [[BigInt(fileRows), BigInt(eventCount / fileRows)]],
  },
  {
    id: 'sql-save-draft',
    title: 'Save three manually entered records from a browser form',
    mode: 'write',
    sql: 'INSERT INTO draft VALUES (0, 0, 0, 0), (1, 0, 37, 113), ' +
      '(2, 0, 74, 226)',
    expected: () => select([0, 1, 2].map(draftRow),
      ['id', 'day', 'account', 'amount']),
  },
];
