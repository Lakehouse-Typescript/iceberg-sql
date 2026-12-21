import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { LocalTable } from 'iceberg-typescript/table';
import { SqlSession, writableIcebergSource } from '../../dist/index.js';

const { values } = parseArgs({
  options: {
    rows: { type: 'string', default: '1600000' },
    'budget-mib': { type: 'string', default: '256' },
  },
});
const count = Number(values.rows);
const budgetBytes = Number(values['budget-mib']) * 1024 * 1024;
assert(
  Number.isSafeInteger(count) && count > 0, 'rows must be a positive integer',
);
assert(Number.isSafeInteger(budgetBytes) && budgetBytes > 0,
  'budget-mib must be a positive number of bytes');

const directory = await mkdtemp(join(tmpdir(), 'iceberg-merge-benchmark-'));
const started = performance.now();
try {
  const initial = await LocalTable.create(directory, {
    type: 'struct',
    'schema-id': 0,
    fields: [
      { id: 1, name: 'id', type: 'long', required: true },
      { id: 2, name: 'value', type: 'long', required: true },
    ],
  });
  async function* rows() {
    for (let id = 0; id < count; id++) {
      yield { id: BigInt(id), value: BigInt(id) };
    }
  }
  const table = await initial.append(rows(), { maxRowsPerFile: 100_000 });
  const mergeStarted = performance.now();
  const sql = new SqlSession({ limits: { maxWorkingMemoryBytes: budgetBytes } })
    .register('orders', writableIcebergSource(table));
  await sql.execute(
    'MERGE INTO orders AS target ' +
      'USING (SELECT id + 1 AS id, value FROM orders) AS source ' +
      'ON target.id = source.id ' +
      'WHEN MATCHED THEN UPDATE SET value = source.value + 2 ' +
      'WHEN NOT MATCHED THEN INSERT (id, value) ' +
      'VALUES (source.id, source.value + 2)',
  );
  const mergeMs = performance.now() - mergeStarted;
  const seen = new Uint8Array(Math.ceil((count + 1) / 8));
  let verified = 0;
  for await (const row of (await LocalTable.open(directory)).scan()) {
    const id = Number(row.id);
    assert(Number.isSafeInteger(id) && id >= 0 && id <= count);
    const byte = Math.floor(id / 8);
    const mask = 1 << (id & 7);
    assert.equal(seen[byte] & mask, 0, 'duplicate row');
    seen[byte] |= mask;
    assert.equal(row.value, id === 0 ? 0n : BigInt(id) + 1n);
    verified++;
  }
  assert.equal(verified, count + 1);
  console.log(JSON.stringify({
    sourceRows: count,
    verifiedRows: verified,
    budgetBytes,
    mergeMs: Math.round(mergeMs),
    totalMs: Math.round(performance.now() - started),
    peakRssBytes: process.resourceUsage().maxRSS * 1024,
  }, null, 2));
} finally {
  await rm(directory, { recursive: true, force: true });
}
