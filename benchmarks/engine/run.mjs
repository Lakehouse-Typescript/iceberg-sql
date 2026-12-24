import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(import.meta.url);
const engine = process.argv[2];
const size = Number(process.env.ROWS ?? 100000);
assert.ok(Number.isSafeInteger(size) && size >= 2);
if (!engine) {
  for (const name of ['iceberg-sql', 'spark-sql']) {
    execFileSync(process.execPath, [here, name], {
      stdio: 'inherit',
      env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' },
    });
  }
} else {
  const root = process.env.PROJECTS ?? fileURLToPath(
    new URL('../../../', import.meta.url),
  );
  const entry = (name, path) =>
    pathToFileURL(resolve(root, name, 'dist', path)).href;
  const times = {};
  async function measure(name, operation) {
    const start = performance.now();
    const result = await operation();
    const { rss, heapUsed } = process.memoryUsage();
    times[name] = { ms: performance.now() - start, rss, heapUsed };
    return result;
  }
  const { SqlSession, writableIcebergSource } = await measure(
    'import', () => import(entry(engine, 'index.js')),
  );
  const db = new SqlSession();
  await measure('firstQuery', () => db.query('SELECT 1'));
  const { LocalTable } = await import(
    entry('iceberg-typescript', 'entrypoints/table.js')
  );
  const dir = await mkdtemp(join(tmpdir(), 'sql-execution-'));
  try {
    const schema = {
      type: 'struct', 'schema-id': 0, fields: [
        { id: 1, name: 'id', type: 'long', required: true },
        { id: 2, name: 'bucket', type: 'long', required: true },
      ],
    };
    const select = 'SELECT id, id % 4 AS bucket FROM range(' + size + ')';
    const make = async (name, options) => {
      const table = await LocalTable.create(join(dir, name), schema, {
        formatVersion: 2,
      });
      db.register(name, writableIcebergSource(table, options));
      const result = await measure('insert_' + name, () =>
        db.execute('INSERT INTO ' + name + ' ' + select));
      assert.equal(result.rowsWritten ?? result.rowsAffected, BigInt(size));
      return LocalTable.open(join(dir, name));
    };
    await make('orders');
    const reference = await make('baseline');
    const group = 'SELECT bucket, count(*) FROM orders GROUP BY bucket';
    const profile = await measure('group', () => db.explainAnalyze(group));
    const cutoff = Math.floor(size / 2);
    await measure('deleteSql', () =>
      db.execute('DELETE FROM orders WHERE id < ' + cutoff));
    const native = await measure('deleteNative', () =>
      reference.deleteWhere({ op: 'lt', column: 'id', value: BigInt(cutoff) }));
    const checks = [native, await LocalTable.open(join(dir, 'orders'))];
    if (engine === 'iceberg-sql') {
      await make('fast_orders', { countMutationRows: false });
      const result = await measure('deleteWithoutCount', () =>
        db.execute('DELETE FROM fast_orders WHERE id < ' + cutoff));
      assert.equal('rowsAffected' in result, false);
      checks.push(await LocalTable.open(join(dir, 'fast_orders')));
    }
    for (const table of checks) {
      let count = 0;
      let sum = 0n;
      for await (const row of table.scan()) {
        assert.ok(row.id >= BigInt(cutoff) && row.id < BigInt(size));
        assert.equal(row.bucket, row.id % 4n);
        count++;
        sum += row.id;
      }
      assert.equal(count, size - cutoff);
      const ends = BigInt(size - 1) + BigInt(cutoff);
      assert.equal(sum, BigInt(count) * ends / 2n);
    }
    console.log(JSON.stringify({
      engine, size, node: process.version, times, profile,
      peakRssKiB: process.resourceUsage().maxRSS,
    }, (_, value) => typeof value === 'bigint' ? String(value) : value));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
