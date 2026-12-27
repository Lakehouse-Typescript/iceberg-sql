import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.env.PROJECTS ??
  fileURLToPath(new URL('../../../', import.meta.url));
const load = path => import(pathToFileURL(resolve(root, path)).href);
const engine = process.argv[2] ?? 'iceberg-sql';
assert.ok(['iceberg-sql', 'spark-sql'].includes(engine));
const size = Number(process.env.ROWS ?? 1000000);
const chunks = Number(process.env.CHUNKS ?? 1);
assert.ok(Number.isSafeInteger(chunks) && chunks >= 1 && chunks <= size);
const pairs = Number(process.env.PAIRS ?? 4);
assert.ok(Number.isSafeInteger(size) && size >= 2);
assert.ok(Number.isSafeInteger(pairs) && pairs >= 2 && pairs % 2 === 0);
const mode = process.env.DELETE_MODE ?? 'copy-on-write';
assert.ok(['copy-on-write', 'merge-on-read'].includes(mode));
const { LocalTable } =
  await load('iceberg-typescript/dist/entrypoints/table.js');
const { SqlSession, writableIcebergSource } =
  await load(engine + '/dist/index.js');
const schema = { type: 'struct', 'schema-id': 0, fields: [
  { id: 1, name: 'id', type: 'long', required: true },
  { id: 2, name: 'bucket', type: 'long', required: true },
] };
const cutoff = Math.floor(size / 2);
const where = { op: 'lt', column: ['id'], value: BigInt(cutoff) };
const dir = await mkdtemp(join(tmpdir(), 'paired-delete-'));
const create = path => LocalTable.create(path, schema, {
  formatVersion: 2, properties: { 'write.delete.mode': mode },
});

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] +
    sorted[Math.floor(sorted.length / 2)]) / 2;
}

async function run(path, files, sql) {
  const table = await (await create(path)).appendFiles(files,
    { trustFileMetadata: true });
  const stages = [];
  const metrics = { countCalls: 0, scanCalls: 0, deleteCalls: 0, stages };
  const observed = new Proxy(table, {
    get(target, key) {
      const fn = Reflect.get(target, key, target);
      if (typeof fn !== 'function') {return fn;}
      if (key === 'deleteWhere' || key === 'deleteWhereWithCount') {
        return (predicate, options) => {
          metrics.deleteCalls++;
          metrics.method = key;
          metrics.predicate = predicate;
          return fn.call(target, predicate,
            { ...options, onTiming: event => stages.push(event) });
        };
      }
      return (...args) => {
        if (key === 'countRows') {metrics.countCalls++;}
        if (key === 'scanColumns') {metrics.scanCalls++;}
        return fn.apply(target, args);
      };
    },
  });
  const db = new SqlSession().register('orders',
    writableIcebergSource(observed));
  const statement = 'DELETE FROM orders WHERE id < ' + cutoff;
  const start = performance.now();
  const result = sql ? await db.execute(
    statement) : await observed.deleteWhere(where
  );
  metrics.ms = performance.now() - start;
  assert.equal(metrics.deleteCalls, 1);
  assert.equal(metrics.countCalls, 0);
  assert.equal(metrics.scanCalls, 0);
  assert.deepEqual(metrics.predicate, where);
  if (sql && engine === 'iceberg-sql') {
    assert.equal(result.rowsAffected, BigInt(cutoff));
  }
  const committed = await LocalTable.open(path);
  const snapshot = committed.currentSnapshot();
  assert.notEqual(snapshot['snapshot-id'],
    table.currentSnapshot()['snapshot-id']);
  metrics.summary = snapshot.summary;
  const seen = new Uint8Array(size - cutoff);
  let count = 0;
  for await (const { id, bucket } of committed.scan()) {
    const index = Number(id) - cutoff;
    assert.equal(seen[index], 0);
    seen[index] = 1;
    assert.equal(bucket, id % 4n);
    count++;
  }
  assert.equal(count, size - cutoff);
  return metrics;
}

try {
  const seed = await create(join(dir, 'seed'));
  const db = new SqlSession().register('seed', writableIcebergSource(seed));
  for (let index = 0; index < chunks; index++) {
    const start = Math.floor(index * size / chunks);
    const end = Math.floor((index + 1) * size / chunks);
    await db.execute(`INSERT INTO seed SELECT id, id % 4 AS bucket
      FROM range(${start}, ${end})`);
  }
  const source = await LocalTable.open(join(dir, 'seed'));
  const files = [];
  for (const {file} of await source.planFiles()) {
    files.push(await source.describeDataFile(file.path));
  }
  const samples = [];
  for (let pair = 0; pair <= pairs; pair++) {
    const order = pair % 2 ? ['sql', 'native'] : ['native', 'sql'];
    const sample = { order };
    for (const name of order) {
      sample[name] = await run(join(dir, pair + '-' + name),
        files, name === 'sql');
    }
    for (const key of ['operation', 'added-data-files', 'deleted-data-files',
      'added-delete-files', 'added-records',
        'deleted-records', 'added-position-deletes']) {
      assert.equal(sample.sql.summary[key], sample.native.summary[key], key);
    }
    sample.ratio = sample.sql.ms / sample.native.ms;
    if (pair) {samples.push(sample);}
    console.error(pair ? 'pair ' + pair : 'warmup',
      sample.sql.ms.toFixed(1), sample.native.ms.toFixed(1));
  }
  const ratio = median(samples.map(s => s.ratio));
  console.log(JSON.stringify({
    engine, mode, node: process.version, size, pairs,
      chunks, files: files.length, matched: cutoff,
    medianSqlMs: median(samples.map(s => s.sql.ms)),
    medianNativeMs: median(samples.map(s => s.native.ms)),
    medianPairedRatio: ratio, withinTarget: ratio <= 1.2, samples,
  }, (_, value) => typeof value === 'bigint' ? String(value) : value));
} finally {
  await rm(dir, {recursive: true, force: true});
}
