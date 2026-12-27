import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const root = process.env.PROJECTS ??
  fileURLToPath(new URL('../../../', import.meta.url));
const entries = {
  spark: 'spark/dist/index.js',
  'spark-sql': 'spark-sql/dist/index.js',
  'iceberg-sql': 'iceberg-sql/dist/index.js',
  thrift: 'spark-sql/dist/spark-thrift.js',
};

async function sample(name) {
  const url = pathToFileURL(resolve(root, entries[name]));
  const start = performance.now();
  const api = await import(url.href);
  const loaded = performance.now();
  const result = { importMs: loaded - start };
  if (name.endsWith('-sql')) {
    const db = new api.SqlSession();
    const created = performance.now();
    const first = await db.query('SELECT 1');
    const queried = performance.now();
    const second = await db.query('SELECT 1');
    const repeated = performance.now();
    assert.deepEqual(first.rows, [[1]]);
    assert.deepEqual(second.rows, first.rows);
    result.createMs = created - loaded;
    result.firstMs = queried - created;
    result.secondMs = repeated - queried;
  } else {
    assert.equal(typeof api[name === 'spark'
      ? 'SparkContext' : 'connectSparkThrift'], 'function');
  }
  result.peakRssKiB = process.resourceUsage().maxRSS;
  return result;
}

function summarize(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  const median = values.length % 2
    ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { median, p95: sorted[Math.ceil(values.length * 0.95) - 1] };
}

if (process.argv[2] === '--sample') {
  console.log(JSON.stringify(await sample(process.argv[3])));
} else {
  const runs = Number(process.env.RUNS ?? 30);
  assert.ok(Number.isSafeInteger(runs) && runs > 0);
  const names = process.argv.length > 2
    ? process.argv.slice(2) : Object.keys(entries);
  const results = new Map(names.map(name => [name, []]));
  for (const name of names) {assert.ok(Object.hasOwn(entries, name), name);}
  for (let round = 0; round < runs; round++) {
    for (const name of results.keys()) {
      const data = execFileSync(process.execPath,
        [fileURLToPath(import.meta.url), '--sample', name], {
        encoding: 'utf8', env: { ...process.env,
          NODE_DISABLE_COMPILE_CACHE: '1' },
      });
      results.get(name).push(JSON.parse(data));
    }
  }
  for (const [name, samples] of results) {
    const timings = Object.fromEntries(Object.keys(samples[0]).map(key =>
      [key, summarize(samples.map(sample => sample[key]))]));
    console.log(JSON.stringify({ name, node: process.version, runs, timings }));
  }
}
