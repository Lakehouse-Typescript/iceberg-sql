import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.env.PROJECTS ??
  fileURLToPath(new URL('../../../', import.meta.url));
const load = path => import(pathToFileURL(resolve(root, path)).href);
const engine = process.env.ENGINE ?? 'iceberg-sql';
assert.ok(['iceberg-sql', 'spark-sql'].includes(engine));
const { LocalTable } =
  await load('iceberg-typescript/dist/entrypoints/table.js');
const current = await load(engine + '/dist/index.js');
const { memorySource } = current;
const smoke = process.env.SMOKE === '1';
const selection = process.argv.slice(2);
const cases = selection.length ? selection : [...'ABCDEFGH'];
assert.ok(cases.every(name => /^[A-H]$/.test(name)));
const partition = { 'source-id': 3, name: 'shard', transform: 'identity' };

async function create(path, evolving = false) {
  return LocalTable.create(path, {
    type: 'struct', 'schema-id': 0, fields: [
      { id: 1, name: 'id', type: 'long', required: true },
      { id: 2, name: evolving ? 'old_rev' : 'rev',
        type: evolving ? 'int' : 'long', required: true },
      { id: 3, name: 'shard', type: 'long', required: true },
    ],
  }, { formatVersion: 2, properties: { 'commit.retry.min-wait-ms': '0' } });
}

function session(table, {SqlSession, writableIcebergSource} = current) {
  return new SqlSession({limits: {maxWorkingMemoryBytes: 256 * 1024 * 1024}})
    .register('orders', writableIcebergSource(table));
}

async function merge(table, source, action = 's.rev', api = current) {
  const db = session(table, api);
  if (Array.isArray(source)) {
    db.register('changes', memorySource(
      ['id', 'rev', 'shard'].map(name => ({name, type: 'bigint'})), source,
    ));
    source = 'SELECT * FROM changes';
  }
  const start = performance.now();
  await db.execute(`MERGE INTO orders AS t USING (${source}) AS s ON t.id = s.id
    WHEN MATCHED AND s.rev < 0 THEN DELETE
    WHEN MATCHED AND s.rev > t.rev THEN UPDATE SET rev = ${action}
    WHEN NOT MATCHED AND s.rev > 0 THEN
      INSERT (id, rev, shard) VALUES (s.id, s.rev, s.shard)`);
  return performance.now() - start;
}

async function verify(table, total, expected, optional = false) {
  const seen = new Uint8Array(total);
  const start = performance.now();
  let rows = 0;
  for await (const row of table.scan()) {
    const key = Number(row.id);
    assert.equal(seen[key], 0, 'unexpected or repeated key ' + key);
    seen[key] = 1;
    assert.equal(row.rev, BigInt(expected(key)), 'revision for key ' + key);
    assert.equal(row.shard, BigInt(key % 201));
    if (optional) {assert.equal(row.note, null);}
    rows++;
  }
  for (let key = 0; key < total; key++) {
    assert.equal(seen[key], Number(expected(key) >= 0),
      'visibility for key ' + key);
  }
  return {rows, scanMs: performance.now() - start};
}

async function seed(path, size, chunks) {
  const db = session(await create(path));
  for (let i = 0; i < chunks; i++) {
    const start = Math.floor(i * size / chunks),
      end = Math.floor((i + 1) * size / chunks);
    await db.execute(`INSERT INTO orders
      SELECT id, CAST(0 AS BIGINT), id % 201 FROM range(${start}, ${end})`);
  }
  return LocalTable.open(path);
}

function workload(name, size) {
  let changes;
  if (name === 'A') {
    changes = 10;
  } else if (name === 'B') {
    changes = smoke ? 1000 : 10000;
  } else {
    changes = size / 10;
  }
  let inserts;
  if (name === 'A') {
    inserts = 5;
  } else if (name === 'B') {
    inserts = 0;
  } else {
    inserts = changes / 5;
  }
  const deletes = name === 'C' ? changes / 10 : 0;
  const updates = changes - inserts - deletes;
  // A coprime stride visits distinct keys across all ten files.
  const stride = name === 'A' ? 1 : 7919;
  const expected = new Int8Array(size + inserts);
  let random = 42;
  const points = [];
  // Seeded sampling without replacement makes point updates reproducible.
  while (name === 'B' && points.length < changes) {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    const key = Math.floor(random / 2 ** 32 * size);
    if (expected[key]) {continue;}
    expected[key] = 1;
    points.push([BigInt(key), 1n, BigInt(key % 201)]);
  }
  for (let i = 0; i < changes && name !== 'B'; i++) {
    const key = i >= updates + deletes
      ? size + i - updates - deletes : (i * stride) % size;
    assert.equal(expected[key], 0);
    expected[key] = i >= updates && i < updates + deletes ? -1 : 1;
  }
  const source = `SELECT k AS id, v AS rev, k % 201 AS shard FROM (
    SELECT CASE WHEN id >= ${updates + deletes}
      THEN id + ${size - updates - deletes}
      ELSE (id * ${stride}) % ${size} END AS k,
      CASE WHEN id >= ${updates} AND id < ${updates + deletes}
        THEN -1 ELSE 1 END AS v
    FROM range(${changes})) AS changes`;
  return {source: name === 'B' ? points : source,
    expected, changes, updates, inserts, deletes};
}

async function bulk(name, path) {
  const size = (name === 'C' ? 10 : 1) * (smoke ? 10000 : 1000000);
  const table = await seed(path, size, 10);
  const files = await table.planFiles();
  assert.ok(files.length >= 10);
  const {source, expected, changes, updates,
    inserts, deletes} = workload(name, size);
  const ms = await merge(table, source);
  const committed = await LocalTable.open(path);
  const summary = committed.currentSnapshot().summary;
  if (name === 'B') {
    assert.equal(Number(summary['deleted-data-files']), files.length);
  }
  const verified = await verify(committed, expected.length, id => expected[id]);
  assert.equal(verified.rows, size + inserts - deletes);
  return {size, changes, updates, inserts, deletes,
    files: files.length, ms, summary, ...verified};
}

if (process.env.MERGE_BASELINE) {
  assert.deepEqual(selection, ['C'], 'Run the paired benchmark with case C');
  const { compareMerge } = await import('./merge-pairs.mjs');
  await compareMerge({
    baseline: await load(resolve(process.env.MERGE_BASELINE, 'dist/index.js')),
    current, create, seed, merge, verify, workload, LocalTable, engine,
  });
} else {for (const name of cases) {
  const path = await mkdtemp(join(tmpdir(), 'sql-merge-'));
  try {
    const result = 'ABC'.includes(name) ? await bulk(name,
      path) : await scenario(name, path);
    console.log(JSON.stringify({engine, name, smoke,
      ...result, peakRssKiB: process.resourceUsage().maxRSS},
      (_, value) => typeof value === 'bigint' ? String(value) : value));
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}}

function change(id, rev = 1) {
  return [BigInt(id), BigInt(rev), BigInt(id % 201)];
}

async function scenario(name, path) {
  let table = await create(path, name === 'H');
  if (name === 'D') {
    table = await table.updatePartitionSpec([partition]);
    const points = Array.from({length: 1800}, (_, i) => change(i * 201));
    for (let i = 1; i <= 200; i++) {points.push(change(i));}
    table = await table.append(
      points.map(([id, , shard]) => ({id, rev: 0n, shard}))
    );
    const ms = await merge(table, points);
    const committed = await LocalTable.open(path);
    const tasks = await committed.planFiles();
    assert.equal(
      new Set(tasks.map(task => String(task.file.partition.shard))).size, 201
    );
    const verified = await verify(committed, 1799 * 201 + 1,
      id => id <= 200 || id % 201 === 0 ? 1 : -1);
    assert.equal(verified.rows, points.length);
    return {ms, changes: points.length,
      hot: 1800, partitions: 201, ...verified};
  }
  if (name === 'H') {
    table = await table.append([{id: 0n, old_rev: 0, shard: 0n},
      {id: 1n, old_rev: 0, shard: 1n}]);
    table = await table.updateSchema(edit => edit.renameColumn('old_rev', 'rev')
      .updateColumn('rev', 'long').addColumn('note', 'string'));
    table = await table.updatePartitionSpec([partition]);
    const ms = await merge(table, [change(1, 3000000000), change(2)]);
    const committed = await LocalTable.open(path);
    assert.equal(committed.schema.fields.find(
      field => field.name === 'rev').id, 2
    );
    assert.ok(committed.metadata['default-spec-id'] > 0);
    return {ms, ...await verify(committed, 3,
      id => [0, 3000000000, 1][id], true)};
  }
  if (name === 'G') {return replay(table, path);}
  table = await table.append([{id: 0n, rev: 0n, shard: 0n},
    {id: 1n, rev: 0n, shard: 1n}]);
  const snapshot = table.currentSnapshot()['snapshot-id'];
  if (name === 'E') {
    await assert.rejects(merge(table, [change(0), change(0, 2)]),
      /MERGE cardinality violation/i);
    const unchanged = await LocalTable.open(path);
    assert.equal(unchanged.currentSnapshot()['snapshot-id'], snapshot);
    return {duplicateRejected: true, ...await verify(unchanged, 2, () => 0)};
  }
  if (name === 'F') {
    let raced = false;
    const writer = new Proxy(table, {
      get(target, key) {
        if (key === 'mergeInto') {return (rows,
          options) => target.mergeInto(rows, {
          ...options,
          async onProgress(event) {
            if (event.phase === 'commit' && !raced) {
              raced = true;
              await merge(table, [change(0)], 't.rev + 1');
            }
          },
        });}
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await assert.rejects(merge(writer, [change(0, 2)], 't.rev + 1'), error =>
      error.icebergCode === 'COMMIT_CONFLICT' ||
        error.cause?.icebergCode === 'COMMIT_CONFLICT');
    assert.ok(raced);
    const winner = await LocalTable.open(path);
    await verify(winner, 2, id => id === 0 ? 1 : 0);
    await merge(winner, [change(0, 2)], 't.rev + 1');
    const committed = await LocalTable.open(path);
    assert.equal(committed.metadata.snapshots.length,
      table.metadata.snapshots.length + 2);
    assert.equal(committed.currentSnapshot()['parent-snapshot-id'],
      winner.currentSnapshot()['snapshot-id']);
    await verify(table, 2, () => 0);
    return {conflict: true, retries: 1,
      ...await verify(committed, 2, id => id === 0 ? 2 : 0)};
  }
  throw new Error('Unknown MERGE case ' + name);
}

async function replay(initial, path) {
  const size = smoke ? 1000 : 100000;
  const db = session(initial);
  await db.execute(`INSERT INTO orders
    SELECT id, CAST(0 AS BIGINT), id % 201 FROM range(${size})`);
  let table = await LocalTable.open(path);
  const runs = [];
  const batch = [];
  for (let id = 0; id < size; id += 10) {
    batch.push(change(id, id % 100 === 0 ? -1 : 1));
  }
  for (let id = size; id < size + size / 100; id++) {batch.push(change(id));}
  const expected = (id) => {
    if (id >= size) {
      return 1;
    }
    if (id % 100 === 0) {
      return -1;
    }
    return id % 10 === 0 ? 1 : 0;
  };
  for (let i = 0; i < 5; i++) {
    const ms = await merge(table, batch);
    table = await LocalTable.open(path);
    const head = table.currentSnapshot();
    const files = await table.planFiles();
    const state = {
      snapshot: head['snapshot-id'], snapshots: table.metadata.snapshots.length,
      files: files.length,
        deleteFiles: Number(head.summary['total-delete-files'] ?? 0),
    };
    if (i) {assert.deepEqual(state, runs[0].state);}
    const verified = await verify(table, size + size / 100, expected);
    assert.equal(verified.rows, size);
    const query = session(table);
    const start = performance.now();
    const result = await query.query('SELECT SUM(rev) FROM orders');
    const queryMs = performance.now() - start;
    assert.equal(result.rows[0][0], BigInt(size / 10));
    runs.push({ms, state, queryMs, ...verified});
  }
  return {size, changes: batch.length, runs};
}
