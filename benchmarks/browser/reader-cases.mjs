import {
  days, deleteCount, draftRow, eventCount, fileRows, historicalCount,
  hourlyBatchSize, isEqualityDeleted, isPositionDeleted, narrowColumns,
  restoredRow, rowsPerDay, select, shardCount, wideColumns,
} from './model.mjs';

const equals = (column, value) => ({ op: 'eq', column, value });
const range = (lo, hi) => ({ op: 'and', predicates: [
  { op: 'gte', column: 'id', value: lo },
  { op: 'lt', column: 'id', value: hi },
] });
const rareRange = range(42000, 42137);

export const readerCases = [
  {
    id: 'ts-load-table',
    title: 'Open a table with a fresh catalog client',
    mode: 'connect',
    name: 'events',
    expected: () => [2, days, wideColumns],
  },
  {
    id: 'ts-plan-all-shards',
    title: 'Inspect files across 40 daily manifests',
    mode: 'plan',
    name: 'shards',
    expected: () => Array.from({ length: shardCount }, (_, day) => [day, 128n]),
  },
  {
    id: 'ts-plan-one-shard',
    title: 'Plan an export for a single selected day',
    mode: 'plan',
    name: 'shards',
    options: { where: equals('day', 14) },
    expected: () => [[14, 128n]],
  },
  {
    id: 'ts-replan-facets',
    title: 'Plan eight successive day selections on an open table',
    mode: 'replan',
    name: 'shards',
    expected: () => Array.from({ length: 8 }, (_, day) => [[day, 128n]]),
  },
  {
    id: 'ts-metadata-count',
    title: 'Count all live events in a snapshot',
    mode: 'count',
    name: 'events',
    expected: () => BigInt(eventCount),
  },
  {
    id: 'ts-filtered-count',
    title: 'Update the count after selecting a narrow event ID range',
    mode: 'count',
    name: 'events',
    options: { where: rareRange },
    expected: () => 137n,
  },
  {
    id: 'ts-first-row',
    title: 'Show the first matching event in an inspector',
    mode: 'preview',
    name: 'events',
    columns: ['id', 'note'],
    options: { where: range(32768, 32768 + fileRows), limit: 1 },
    expected: (rows) => select([rows[32768]], ['id', 'note']),
  },
  {
    id: 'ts-narrow-export',
    title: 'Export three columns across the full events table',
    mode: 'columns',
    name: 'events',
    columns: narrowColumns,
    expected: (rows) => select(rows, narrowColumns),
  },
  {
    id: 'ts-wide-export',
    title: 'Export all fields, including nullable text and device data',
    mode: 'columns',
    name: 'events',
    columns: wideColumns,
    expected: (rows) => select(rows, wideColumns),
  },
  {
    id: 'ts-arrow-chart',
    title: 'Load two days of chart data as Arrow record batches',
    mode: 'arrow',
    name: 'events',
    columns: narrowColumns,
    options: { where: range(rowsPerDay * 2, rowsPerDay * 4) },
    expected: (rows) => select(rows.slice(rowsPerDay * 2, rowsPerDay * 4),
      narrowColumns),
  },
  {
    id: 'ts-position-delete-scan',
    title: 'Export events after applying v2 position deletes',
    mode: 'columns',
    name: 'position',
    columns: ['id', 'amount'],
    expected: (rows) => select(rows.slice(0, deleteCount)
      .filter(({ id }) => !isPositionDeleted(id)), ['id', 'amount']),
  },
  {
    id: 'ts-equality-delete-scan',
    title: 'Export live events after equality deletes and a later reinsert',
    mode: 'columns',
    name: 'equality',
    columns: ['id', 'amount'],
    expected: (rows) => select([restoredRow, ...rows.slice(0, deleteCount)
      .filter(({ id }) => !isEqualityDeleted(id))], ['id', 'amount']),
  },
  {
    id: 'ts-historical-export',
    title: 'Export one day from the earlier snapshot of the table',
    mode: 'columns',
    name: 'events',
    columns: narrowColumns,
    options: { where: equals('day', 3) },
    historical: true,
    expected: (rows) => select(rows.slice(0, historicalCount)
      .filter(({ day }) => day === 3), narrowColumns),
  },
  {
    id: 'ts-append-one',
    title: 'Save a single event from a browser form',
    mode: 'append',
    rows: 1,
    expected: () => [[0, 0, 0, 0]],
  },
  {
    id: 'ts-append-batch',
    title: 'Upload a batch of locally collected events',
    mode: 'append',
    rows: hourlyBatchSize,
    expected: () => select(Array.from({ length: hourlyBatchSize },
      (_, id) => draftRow(id)), ['id', 'day', 'account', 'amount']),
  },
];

export function planSummary(tasks) {
  return tasks.map(({ file }) => [file.partition.day, file.recordCount])
    .sort(([left], [right]) => left - right);
}

export const daySelection = (day) => ({ where: equals('day', day) });
