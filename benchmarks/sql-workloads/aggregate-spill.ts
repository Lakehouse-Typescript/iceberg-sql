import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { SqlSession, type ScanRequest } from '../../src/index.ts';

const groups = Number(process.argv[2] ?? 800_000);
if (!Number.isSafeInteger(groups) || groups < 1 || groups > 10_000_000) {
  throw new RangeError('Group count must be between 1 and 10000000');
}

const columns = [
  { name: 'k', type: 'integer' as const },
  { name: 'v', type: 'integer' as const },
];
const source = {
  columns,
  async *scan({ columns: requested, signal }: ScanRequest) {
    for (let start = 0; start < 2 * groups; start += 4096) {
      signal?.throwIfAborted();
      const offset = start;
      const key = (index: number) => groups - 1 - ((offset + index) % groups);
      yield {
        rowCount: Math.min(4096, 2 * groups - start),
        vectors: requested.map(({ name }) => ({
          get: (index: number) => name === 'k' ? key(index) : key(index) % 97,
        })),
      };
    }
  },
};
const sql = new SqlSession({ limits: {
  maxWorkingMemoryBytes: 64 * 1024 * 1024,
  maxAggregateSpillBytes: 2 * 1024 * 1024 * 1024,
} }).register('items', source);
const seen = new Uint8Array(Math.ceil(groups / 8));
const start = performance.now();
let count = 0;
for await (const [key, rows, sum] of
  (await sql.stream('SELECT k, COUNT(*), SUM(v) FROM items GROUP BY k')).rows) {
  assert.equal(typeof key, 'number');
  const id = key as number;
  assert(id >= 0 && id < groups);
  const byte = Math.floor(id / 8);
  const bit = 1 << (id % 8);
  assert.equal(seen[byte]! & bit, 0, `Duplicate group ${id}`);
  seen[byte] = seen[byte]! | bit;
  assert.equal(rows, 2n);
  assert.equal(sum, BigInt(2 * (id % 97)));
  count++;
}
assert.equal(count, groups);
console.log(JSON.stringify({
  groups, rows: 2 * groups, elapsedMs: Math.round(performance.now() - start),
  peakRssKiB: process.resourceUsage().maxRSS,
}));
