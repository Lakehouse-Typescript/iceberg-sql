import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root =
  process.env.PROJECTS ??
  fileURLToPath(new URL('../../../', import.meta.url));
const load = (name, entry = 'index.js') =>
  import(pathToFileURL(resolve(root, name, 'dist', entry)).href);
const { SparkWorkerServer, SparkContext, SparkConf } = await load('spark');
const { rddTableProvider } = await load('spark', 'execution/rdd.js');
const authToken = randomUUID();
const workers = [];
let context;
try {
  for (let i = 0; i < 2; i++) {
    workers.push(await SparkWorkerServer.start({ authToken }));
  }
  context = new SparkContext(
    new SparkConf().setMaster('remote').setExecutors(
      workers.map((worker) => worker.url),
      authToken,
    ),
  );
  const broadcasts = [];
  const broadcast = context.broadcast.bind(context);
  context.broadcast = (value) => {
    const handle = broadcast(value);
    broadcasts.push(handle);
    return handle;
  };
  const input = context.parallelize(
    Array.from({ length: 2000 }, (_, i) => [i, i % 23]),
    8,
  );
  const base = rddTableProvider(input, [
    { name: 'id', type: 'integer' },
    { name: 'k', type: 'integer' },
  ]);
  for (const engine of ['iceberg-sql', 'spark-sql']) {
    const { SqlSession } = await load(engine);
    const session = new SqlSession();
    let counts = 0;
    let scanned = 0;
    let partials = 0;
    const capacities = [];
    const provider = {
      ...base,
      async *aggregatePartitions(request, plan) {
        for await (const part of base.aggregatePartitions(request, plan)) {
          partials++;
          yield part;
        }
      },
      countRows(request) {
        counts++;
        return base.countRows(request);
      },
      async *scan(request) {
        capacities.push(request.partitionTopN?.capacity);
        for await (const batch of base.scan(request)) {
          scanned += batch.rowCount;
          yield batch;
        }
      },
    };
    session.register('events', provider);
    const count = await session.query('SELECT count(*) FROM events');
    assert.deepEqual(count.rows, [[2000n]]);
    assert.equal(counts, 1);
    assert.equal(scanned, 0);
    const grouped =
      'SELECT k, count(*), sum(id), avg(id) FROM events GROUP BY k';
    const result = await session.query(grouped);
    assert.deepEqual(
      result.rows,
      Array.from({ length: 23 }, (_, k) => {
        const n = Math.floor((1999 - k) / 23) + 1;
        const avg = k + ((n - 1) * 23) / 2;
        return [k, BigInt(n), BigInt(n * avg), avg];
      }),
    );
    assert.equal(partials, 23 * 8);
    assert.equal(scanned, 0);
    const schema = [
      { name: 'k', type: 'string' },
      { name: 'v', type: 'bigint' },
    ];
    const nullable = [
      ['b', null],
      [null, 2n],
      ['a', 3n],
      [null, 4n],
      ['b', null],
    ];
    session.register(
      'nullable_values',
      rddTableProvider(context.parallelize(nullable, 3), schema),
    );
    assert.deepEqual(
      (
        await session.query(
          'SELECT k, count(v), sum(v), avg(v), count(v) ' +
            'FROM nullable_values GROUP BY k',
        )
      ).rows,
      [
        ['b', 0n, null, null, 0n],
        [null, 2n, 6n, 3, 2n],
        ['a', 1n, 3n, 3, 1n],
      ],
    );
    const max = (1n << 63n) - 1n;
    const values = [
      ['x', max],
      ['x', 0n],
      ['x', 1n],
      ['x', -1n],
    ];
    session.register(
      'overflow_values',
      rddTableProvider(context.parallelize(values, 2), schema),
    );
    await assert.rejects(
      session.query('SELECT k, sum(v) FROM overflow_values GROUP BY k'),
      { sqlCode: 'NUMERIC_OUT_OF_RANGE' },
    );
    const page = await session.query(
      'SELECT id FROM events ORDER BY k DESC, id ASC LIMIT 4 OFFSET 3',
    );
    assert.deepEqual(page.rows, [[91], [114], [137], [160]]);
    assert.equal(scanned, 7);
    assert.deepEqual(capacities, [7]);
    const filtered = await session.query(
      'SELECT id FROM events WHERE id < 12 ORDER BY k DESC LIMIT 2',
    );
    assert.deepEqual(filtered.rows, [[11], [10]]);
    assert.deepEqual(capacities, [7, undefined]);
    assert.equal(scanned, 2007);
    const ranked = 'SELECT id FROM events ORDER BY id LIMIT 2';
    const limited = new SqlSession({ limits: { maxScannedRows: 10 } });
    limited.register('events', provider);
    await assert.rejects(limited.query(ranked), {
      limitName: 'maxScannedRows',
    });
    await assert.rejects(limited.query('SELECT count(*) FROM events'), {
      limitName: 'maxScannedRows',
    });
    assert.equal(counts, 1);
    const bounded = new SqlSession({
      limits: { maxWorkingMemoryBytes: 65536 },
    });
    bounded.register('events', provider);
    assert.deepEqual((await bounded.query(ranked)).rows, [[0], [1]]);
    await session.explainAnalyze(ranked);
    assert.deepEqual(capacities.slice(2), [
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    await assert.rejects(limited.query(grouped), {
      limitName: 'maxScannedRows',
    });
    await session.explainAnalyze(grouped);
    assert.equal(partials, 23 * 8);
    let joinScans = 0;
    const joinSource = (rows) => {
      const input = rddTableProvider(context.parallelize(rows, 3), [
        { name: 'id', type: 'integer' },
        { name: 'k', type: 'integer' },
      ]);
      return {
        ...input,
        scan(request) {
          joinScans++;
          return input.scan(request);
        },
      };
    };
    const a = joinSource([[1, 1], [2, 1], [3, null], [4, 2]]);
    const b = joinSource([[5, 1], [6, 1], [7, null], [8, 3]]);
    session.register('lhs', a);
    session.register('rhs', b);
    const joined = 'SELECT l.id, r.id FROM lhs l JOIN rhs r ON l.k = r.k';
    const before = broadcasts.length;
    const pairs = [[1, 5], [1, 6], [2, 5], [2, 6]];
    assert.deepEqual((await session.query(joined)).rows.slice().sort(), pairs);
    assert.equal(joinScans, 0);
    assert.equal(broadcasts.length, before + 1);
    assert.equal(broadcasts.at(-1).isDestroyed, true);
    const threshold = 'spark.sql.autoBroadcastJoinThreshold';
    context.conf.set(threshold, '-1');
    const advisory = 'spark.sql.adaptive.advisoryPartitionSizeInBytes';
    for (const [size, tasks] of [['0', 9], ['4194304', 7]]) {
      context.conf.set(advisory, size);
      const run = await context.withJobMetrics(() => session.query(joined));
      assert.deepEqual(run.value.rows.slice().sort(), pairs);
      assert.deepEqual(run.metrics.map(job => job.taskCount), [tasks]);
    }
    context.conf.set(threshold, '1048576');
    const outer = joined.replace(' JOIN ', ' FULL JOIN ');
    assert.deepEqual((await session.query(outer)).rows.slice().sort(),
      [...pairs, [3, null], [4, null], [null, 7], [null, 8]].sort());
    assert.equal(joinScans, 0);
    assert.equal(broadcasts.length, before + 1);
    const limitName = engine === 'iceberg-sql'
      ? 'maxJoinComparisons'
      : 'maxScannedRows';
    const budget = new SqlSession({ limits: { [limitName]: 1 } });
    budget.register('lhs', a);
    budget.register('rhs', b);
    await assert.rejects(budget.query(joined), {
      limitName,
    });
    assert.ok(joinScans > 0);
    const stream = await session.streamBatches(
      'SELECT id + 1 AS n FROM events', { batchSize: 37 },
    );
    let seen = 0;
    for await (const batch of stream.batches) {
      assert.ok(batch.rowCount > 0 && batch.rowCount <= 37);
      for (let i = 0; i < batch.rowCount; i++) {
        assert.equal(batch.vectors[0].get(i), ++seen);
      }
    }
    assert.equal(seen, 2000);
    console.log(
      engine,
      'joins, grouped aggregation, count, ranking and scan fallbacks passed',
    );
  }
  assert.ok(workers.every((worker) => worker.completedTaskCount > 0));
} finally {
  try {
    await context?.stop();
  } finally {
    await Promise.all(workers.map((worker) => worker.close()));
  }
}
