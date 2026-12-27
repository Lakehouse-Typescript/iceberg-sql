import { schema, orders, insert, countries } from './orders-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const size = Number(process.env.ROWS ?? 1_000_000);
assert.ok(Number.isSafeInteger(size) && size > 0 && size <= 1_000_000_000);
const engines = ['native', 'iceberg-sql', 'spark-sql'];
const engine = process.argv[2];
const root =
  process.env.PROJECTS ??
  fileURLToPath(new URL('../../../', import.meta.url));
const entry = (name, path) =>
  pathToFileURL(resolve(root, name, 'dist', path)).href;
async function verify(table) {
  const seen = new Uint8Array(Math.ceil(size / 8));
  let count = 0;
  for await (const row of table.scan()) {
    const { id, customer_id: customerId, country, amount } = row;
    assert.ok(id >= 0n && id < BigInt(size));
    const i = Number(id);
    const mask = 1 << (i % 8);
    assert.equal(seen[i >> 3] & mask, 0, 'duplicate order ' + id);
    seen[i >> 3] |= mask;
    assert.equal(customerId, id % 100000n);
    assert.equal(country, countries[i % 4]);
    const cents = id * 125n;
    assert.equal(
      amount,
      String(cents / 100n) + '.' + String(cents % 100n).padStart(2, '0'),
    );
    count++;
  }
  assert.equal(count, size);
}

if (!engine) {
  for (const name of engines) {
    execFileSync(process.execPath, [fileURLToPath(import.meta.url), name], {
      stdio: 'inherit',
    });
  }
} else {
  assert.ok(engines.includes(engine));
  const { LocalTable } = await import(
    entry('iceberg-typescript', 'entrypoints/table.js')
  );
  const dir = await mkdtemp(join(tmpdir(), 'orders-ingest-'));
  try {
    const table = await LocalTable.create(dir, schema, { formatVersion: 2 });
    let write = () => table.append(orders(size));
    if (engine !== 'native') {
      const { SqlSession, writableIcebergSource } = await import(
        entry(engine, 'index.js')
      );
      const db = new SqlSession().register(
        'orders',
        writableIcebergSource(table),
      );
      const sql = insert(size);
      write = () => db.execute(sql);
    }
    const before = process.memoryUsage();
    const start = performance.now();
    const result = await write();
    const ms = performance.now() - start;
    const after = process.memoryUsage();
    const peakRssKiB = process.resourceUsage().maxRSS;
    if (engine !== 'native') {
      assert.equal(result.rowsWritten ?? result.rowsAffected, BigInt(size));
    }
    await verify(await LocalTable.open(dir));
    console.log(
      JSON.stringify({
        engine,
        size,
        node: process.version,
        ms,
        before,
        after,
        peakRssKiB,
      }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
