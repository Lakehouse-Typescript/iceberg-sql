import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { SqlSession, type Column, type ScanRequest } from '../../src/index.ts';

const keys = Number(process.argv[2] ?? 800_000);
if (!Number.isSafeInteger(keys) || keys < 1 || keys > 10_000_000) {
  throw new RangeError('Key count must be between 1 and 10000000');
}
const columns: Column[] = [
  { name: 'k', type: 'integer' },
  { name: 'v', type: 'integer' },
];
const source = {
  columns,
  async *scan({ columns: requested, signal }: ScanRequest) {
    for (let start = 0; start < keys; start += 4096) {
      signal?.throwIfAborted();
      const offset = start;
      const key = (index: number) => keys - 1 - offset - index;
      yield {
        rowCount: Math.min(4096, keys - start),
        vectors: requested.map(({ name }) => ({
          get: (index: number) => name === 'k' ? key(index) : key(index) % 97,
        })),
      };
    }
  },
};
const sql = new SqlSession({ limits: {
  maxWorkingMemoryBytes: 64 * 1024 * 1024,
  maxJoinSpillBytes: 2 * 1024 * 1024 * 1024,
} }).register('l', source).register('r', source);
const seen = new Uint8Array(Math.ceil(keys / 8));
const start = performance.now();
let count = 0;
for await (const [key, value] of
  (await sql.stream('SELECT a.k, b.v FROM l a JOIN r b ON a.k = b.k')).rows) {
  assert(typeof key === 'number');
  const id = key;
  assert(id >= 0 && id < keys);
  const byte = Math.floor(id / 8);
  const bit = 1 << (id % 8);
  const previous = seen[byte] ?? 0;
  assert.equal(previous & bit, 0, `Duplicate key ${id}`);
  seen[byte] = previous | bit;
  assert.equal(value, id % 97);
  count++;
}
assert.equal(count, keys);
console.log(JSON.stringify({
  keys, rows: count, elapsedMs: Math.round(performance.now() - start),
  peakRssKiB: process.resourceUsage().maxRSS,
}));
